/**
 * 記憶體快取管理器
 *
 * 為 Zeabur 免費層優化的輕量級快取系統
 * - 使用 LRU 策略自動清除舊資料
 * - 記憶體限制保護（預設 50MB）
 * - TTL 支援
 */

import { randomUUID } from "crypto";
import { redactCacheKeyForLog } from "./log-hash";
import { logger } from "./logger";
import {
  isRedisReady,
  redisAcquireLock,
  redisBumpTagVersion,
  redisGetTagVersions,
  redisSetJsonForFill,
  redisDeleteByPrefix,
  redisDeleteKeys,
  redisDeleteKey,
  redisGetJsonWithTtl,
  redisReleaseLock,
  redisSetJson,
  redisTagAddKeys,
  redisTagDelete,
  redisTagGetKeys,
  setOnCacheGenerationAdopted,
} from "./redis-client";

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  size: number; // 估計的記憶體大小（bytes）
  /** 第 6 輪審查 BL：entry 自己記錄所屬 tags，removeLocal 只需處理這些 tag，不再掃全部 tagIndex。 */
  tags?: string[];
}

interface CacheStats {
  hits: number;
  misses: number;
  size: number;
  itemCount: number;
  memoryUsage: number;
  hitRate: number;
  pendingRequests?: number;
}

const ESTIMATE_MAX_DEPTH = 3;
const ESTIMATE_MAX_ITEMS = 40;
const CLEANUP_SCAN_LIMIT = 1000;
const HIGH_PRESSURE_RATIO = 0.9;
const TARGET_PRESSURE_RATIO = 0.75;
// 第 6 輪審查 DS N2：每個 entry 除 value 外的固定開銷估計（Map entry、CacheEntry 物件、
// expiry/tag 索引等），加上 key 字串本身 key.length*2，讓 50MB 上限也管得住大量小 entry。
const ENTRY_OVERHEAD_BYTES = 300;
// 第 6 輪審查 DS N2/JQ：大量、只以完整 key 刪除的 lookup sentinel 不建
// prefix 索引；deletePattern 對 "lookup:" 前綴本就會索引未命中而全掃。
const UNINDEXED_KEY_PREFIX = "lookup:";
const CACHE_CLEAR_REDIS_NAMESPACE =
  (process.env.CACHE_CLEAR_REDIS_NAMESPACE || "false").toLowerCase() === "true";

export interface CacheSetOptions {
  /** 只使用本機快取，不讀寫 Redis。auth snapshot/tokenVersion 使用，避免舊值經 Redis 復活。 */
  localOnly?: boolean;
  /**
   * 第 6 輪審查 BL：getOrSet 系列專用。factory 結果傳入後回 false 就不寫入快取
   * （本機與 Redis 皆不寫），但仍照常回傳給呼叫者與合併中的等待者。
   * 用於部分失敗的聚合結果：回給前端可以，但不能快取 TTL 長度。
   */
  shouldCache?: (value: unknown) => boolean;
  /**
   * 第 6 輪審查 OS：fill 確定寫入後才呼叫（Lua version 比對通過、
   * 或無 Redis 的本機寫入）。shouldCache 在 version 比對前執行，
   * 副作用寫入（如 revenue staleKey）放這裡才不會繞過跨實例失效；
   * version 未知 fail-closed 分支與 Redis 命中回填不呼叫。
   */
  onFillCommitted?: (value: unknown) => void;
  /** 內部用：Redis 命中回填 L1（與 factory 的 localOnly 區分，OV）。 */
  redisBackfill?: boolean;
}

interface FillToken {
  invalidated: boolean;
  tags: string[];
  // 第 6 輪審查 OB：fill 開始時各 tag 的 Redis version（null = 未讀/讀取
  // 失敗，寫回時 fail-closed 不寫 Redis）。失效期間 version 被 INCR，
  // 他實例的舊 fill 寫回會被 Lua 擋下。
  tagVersions: number[] | null;
  // QM：Redis 熔斷/未連線（unavailable）與失效進行中（null）區分
  tagVersionsUnavailable?: boolean;
}

// NB：世代被其他實例推進時清掉所有本機 L1，避免讀回舊值
const liveCacheManagers = new Set<CacheManager>();
setOnCacheGenerationAdopted(() => {
  for (const manager of liveCacheManagers) manager.clearLocal();
});

export class CacheManager {
  private cache: Map<string, CacheEntry<unknown>>;
  private expiryBuckets: Map<number, Set<string>>;
  private keyToExpiryBucket: Map<string, number>;
  private stats: CacheStats;
  private maxMemoryBytes: number;
  private currentMemoryUsage: number;
  // P1 Fix: 防止快取擊穿 (Cache Stampede) 的等待隊列
  private pendingPromises: Map<string, Promise<unknown>>;
  // 第 6 輪審查 AW：fill 期間若有 explicit set/delete/invalidate，舊 factory
  // 結果不得再寫回快取；pending 也要同步移除，失效後的新呼叫者不能合併到舊 fill。
  private inflightFills: Map<string, Set<FillToken>>;
  // 第 6 輪審查 OO：進行中的 invalidateTag（tag -> 計數）
  private activeInvalidations: Map<string, number>;
  // 第 6 輪審查 GP：delete 世代。getOrSet 外的「讀 DB 後 set」路徑
  // （viewer lookup sentinel）用它防失效被舊寫入蓋掉
  private keyEpochs: Map<string, { epoch: number; updatedAt: number }>;
  // PQ：epoch 用實例層級單調序號，cleanup 刪除後重建也不會重用舊值（防 ABA）
  private epochSeq = 0;
  private epochFloor = 0;
  /** 動態判斷 Redis 是否已連線 */
  private get redisEnabled(): boolean {
    return isRedisReady();
  }
  private tagIndex: Map<string, Set<string>>;
  private prefixIndex: Map<string, Set<string>>;
  private readonly redisLockTtlMs = 15000;
  private readonly redisWaitRetries = 8;
  private readonly redisWaitIntervalMs = 120;
  private readonly cleanupScanLimit = CLEANUP_SCAN_LIMIT;

  constructor(maxMemoryMB: number = 50) {
    liveCacheManagers.add(this);
    this.cache = new Map();
    this.expiryBuckets = new Map();
    this.keyToExpiryBucket = new Map();
    this.pendingPromises = new Map();
    this.inflightFills = new Map();
    this.activeInvalidations = new Map();
    this.keyEpochs = new Map();

    this.tagIndex = new Map();
    this.prefixIndex = new Map();
    this.stats = {
      hits: 0,
      misses: 0,
      size: 0,
      itemCount: 0,
      memoryUsage: 0,
      hitRate: 0,
    };
    this.maxMemoryBytes = maxMemoryMB * 1024 * 1024;
    this.currentMemoryUsage = 0;

    // Zeabur 免費層優化：平衡 CPU 與記憶體（每 5 分鐘）
    const cleanupInterval = setInterval(() => this.cleanup(), 5 * 60 * 1000);

    // Don't prevent Node.js from exiting
    if (cleanupInterval.unref) {
      cleanupInterval.unref();
    }
  }

  // ... (set, get, delete, clear, deletePattern, deleteRevenueCache methods remain unchanged)

  /**
   * 設定快取項目
   */
  private setInternal<T>(
    key: string,
    value: T,
    ttlSeconds: number = 300,
    tags: string[] = [],
    options: CacheSetOptions = {}
  ): void {
    // 第 6 輪審查 DS N2：容量計入 key 與每筆固定開銷，不只 value
    const size = this.estimateSize(value) + key.length * 2 + ENTRY_OVERHEAD_BYTES;

    if (this.currentMemoryUsage > this.maxMemoryBytes * HIGH_PRESSURE_RATIO) {
      this.cleanup(this.cleanupScanLimit);
    }

    // 如果單個項目超過最大記憶體限制的 25%，拒絕快取 (Zeabur 免費層優化)
    if (size > this.maxMemoryBytes * 0.25) {
      // QI：拒絕寫入前先移除同 key 舊值，呼叫端以為已覆寫時不續供舊值
      this.removeLocal(key);
      logger.warn(
        "Cache",
        `Item too large to cache: ${redactCacheKeyForLog(key)} (${(size / 1024 / 1024).toFixed(2)}MB)`
      );
      return;
    }

    // 如果快取已滿，使用 LRU 策略清除舊項目
    while (this.currentMemoryUsage + size > this.maxMemoryBytes && this.cache.size > 0) {
      this.evictOldest();
    }

    // 如果 key 已存在，先減去舊值的大小
    const existing = this.cache.get(key);
    if (existing) {
      this.currentMemoryUsage -= existing.size;
      this.untrackKeyIndexes(key);
      this.untrackExpiry(key);
    }

    // 第 6 輪審查 BL：覆寫時沿用舊 entry 的 tags（tagIndex 原本就不會因覆寫而移除
    // 舊 tag，行為不變），讓 entry.tags 與 tagIndex 保持一致。
    const entryTags =
      existing?.tags && existing.tags.length > 0
        ? Array.from(new Set([...existing.tags, ...tags]))
        : tags;
    const entry: CacheEntry<T> = {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
      size,
      ...(entryTags.length > 0 ? { tags: entryTags } : {}),
    };

    this.cache.set(key, entry as CacheEntry<unknown>);
    this.trackKeyIndexes(key);
    this.trackExpiry(key, entry.expiresAt);
    this.currentMemoryUsage += size;
    this.stats.itemCount = this.cache.size;
    this.stats.memoryUsage = this.currentMemoryUsage;

    if (this.redisEnabled && !options.localOnly) {
      void redisSetJson(key, value, ttlSeconds).catch((err) =>
        logger.warn("Cache", `Redis setJson failed for key ${redactCacheKeyForLog(key)}`, err)
      );
      if (tags.length > 0) {
        for (const tag of tags) {
          // 第 6 輪審查 BL：帶上 TTL，Redis tag 索引據此清掉過期成員並設定自身 TTL
          void redisTagAddKeys(tag, [key], ttlSeconds).catch((err) =>
            logger.warn(
              "Cache",
              `Redis tagAddKeys failed for tag ${redactCacheKeyForLog(tag)}`,
              err
            )
          );
        }
      }
    }

    if (tags.length > 0) {
      for (const tag of tags) {
        const bucket = this.tagIndex.get(tag) || new Set<string>();
        bucket.add(key);
        this.tagIndex.set(tag, bucket);
      }
    }
  }

  set<T>(key: string, value: T, ttlSeconds: number = 300, options: CacheSetOptions = {}): void {
    this.invalidateFillsForKey(key);
    this.setInternal(key, value, ttlSeconds, [], options);
  }

  setWithTags<T>(
    key: string,
    value: T,
    ttlSeconds: number = 300,
    tags: string[] = [],
    options: CacheSetOptions = {}
  ): void {
    this.invalidateFillsForKey(key);
    this.setInternal(key, value, ttlSeconds, tags, options);
  }

  private registerFill(key: string, tags: string[]): FillToken {
    // OO：失效進行中才開始的 fill，factory 可能讀到尚未清掉的內層
    // 快取舊值（巢狀快取同 tag），且外層 key 不在失效快照內、version
    // 比對也會通過（讀到 INCR1 後的新 version、寫回在 INCR2 前），
    // 已刪除資料會被寫回 Redis+L1 活到 TTL。這類 fill 只回傳值、
    // 不寫快取（token 預先標失效）。
    const token: FillToken = {
      invalidated: tags.some((tag) => (this.activeInvalidations.get(tag) ?? 0) > 0),
      tags: [...tags],
      tagVersions: null,
    };
    const bucket = this.inflightFills.get(key) || new Set<FillToken>();
    bucket.add(token);
    this.inflightFills.set(key, bucket);
    return token;
  }

  private unregisterFill(key: string, token: FillToken): void {
    const bucket = this.inflightFills.get(key);
    if (!bucket) return;
    bucket.delete(token);
    if (bucket.size === 0) {
      this.inflightFills.delete(key);
    }
  }

  private invalidateFillsForKey(key: string): void {
    const bucket = this.inflightFills.get(key);
    if (bucket) {
      for (const token of bucket) {
        token.invalidated = true;
      }
    }
    this.pendingPromises.delete(key);
  }

  private invalidateFillsMatching(predicate: (key: string, token: FillToken) => boolean): void {
    for (const [key, bucket] of this.inflightFills.entries()) {
      let matched = false;
      for (const token of bucket) {
        if (predicate(key, token)) {
          token.invalidated = true;
          matched = true;
        }
      }
      if (matched) {
        this.pendingPromises.delete(key);
      }
    }
  }

  private async commitFill<T>(
    key: string,
    token: FillToken,
    value: T,
    ttlSeconds: number,
    tags: string[],
    options: CacheSetOptions = {}
  ): Promise<T> {
    if (token.invalidated) {
      const existing = this.cache.get(key) as CacheEntry<T> | undefined;
      if (existing && Date.now() <= existing.expiresAt) {
        return existing.value;
      }
      return value;
    }

    if (options.shouldCache && !options.shouldCache(value)) {
      return value;
    }

    // 第 6 輪審查 OB：帶 tag 的 fill 寫回 Redis 前原子比對 tag version。
    // 期間任何實例 invalidateTag 都會 INCR version，舊值不寫 Redis、
    // 不寫 L1（只回傳給本次呼叫者）；version 未知（讀取失敗）同樣
    // fail-closed 只寫 L1。Redis 命中回填 L1（localOnly 且有 version）
    // 則重讀 version 比對，失效空窗讀到的舊值不回填。
    if (tags.length > 0 && this.redisEnabled && token.tagVersions) {
      if (options.localOnly) {
        const current = await redisGetTagVersions(tags);
        if (
          !current ||
          current === "unavailable" ||
          current.some((version, i) => version !== token.tagVersions?.[i])
        ) {
          return value;
        }
        // 第 6 輪審查 OG：await 期間世代 adopt 的 clearLocal 會把 token
        // 標失效（世代 bump 不 INCR tag version，比對仍通過），不重查
        // 就會把舊值寫回剛清完的 L1 活到 TTL。與 Lua 分支對齊重查。
        if (token.invalidated) {
          return value;
        }
      } else {
        const written = await redisSetJsonForFill(key, value, ttlSeconds, tags, token.tagVersions);
        if (written === "conflict") {
          return value;
        }
        if (written === "error") {
          // RW：Redis 能讀不能寫時重讀 version，相符短 TTL 只寫 L1
          const current = await redisGetTagVersions(tags);
          if (
            !token.invalidated &&
            Array.isArray(current) &&
            current.every((version, i) => version === token.tagVersions?.[i])
          ) {
            this.setInternal(key, value, Math.min(ttlSeconds, 30), tags, {
              ...options,
              localOnly: true,
            });
          }
          return value;
        }
        // Lua 往返期間本機失效可能已發生：Redis 值會被該次失效的
        // tag 索引刪除涵蓋，L1 就不要再寫入舊值。
        if (token.invalidated) {
          return value;
        }
        this.setInternal(key, value, ttlSeconds, tags, { ...options, localOnly: true });
        options.onFillCommitted?.(value);
        return value;
      }
    } else if (tags.length > 0 && this.redisEnabled && !options.localOnly) {
      if (token.tagVersionsUnavailable) {
        // QM：熔斷期間讀不到 Redis，不會讀到失效中舊值；短 TTL 寫 L1
        // 避免所有請求打 DB；殘留上限 30 秒（恢復不保證清 L1）
        this.setInternal(key, value, Math.min(ttlSeconds, 30), tags, {
          ...options,
          localOnly: true,
        });
        return value;
      }
      // QI：version 未知（失效進行中或讀取失敗）fail-closed，L1 也不寫；
      // 否則巢狀 fill 讀到他實例失效中的舊值會在 L1 留滿 TTL（隱私）
      return value;
    }

    // OV：Redis 命中回填時 tag version 未知（讀取失敗）屬 fail-open，
    // 失效空窗舊值會不比對就回填 L1；比照 OH fail-closed 只回傳值。
    if (options.redisBackfill && tags.length > 0 && this.redisEnabled && !token.tagVersions) {
      return value;
    }
    this.setInternal(key, value, ttlSeconds, tags, options);
    if (!options.localOnly) {
      options.onFillCommitted?.(value);
    }
    return value;
  }

  private removeLocal(key: string): void {
    const entry = this.cache.get(key);
    if (entry) {
      this.currentMemoryUsage -= entry.size;
      this.cache.delete(key);
      this.untrackKeyIndexes(key);
      this.untrackExpiry(key);
      this.stats.itemCount = this.cache.size;
      this.stats.memoryUsage = this.currentMemoryUsage;
    }

    // 第 6 輪審查 BL：只處理 entry 自己的 tags（O(該 entry 的 tag 數)），不再每次
    // 刪除/過期/LRU 淘汰都掃全部 tagIndex（O(全部 tag 數)）。tagIndex 只在
    // setInternal 跟著 entry 一起寫入，沒有 entry 的 key 不會在 tagIndex 裡。
    for (const tag of entry?.tags ?? []) {
      const keys = this.tagIndex.get(tag);
      if (!keys) continue;
      keys.delete(key);
      if (keys.size === 0) {
        this.tagIndex.delete(tag);
      }
    }
  }

  /**
   * 獲取快取項目
   */
  get<T>(key: string): T | null {
    const entry = this.cache.get(key) as CacheEntry<T> | undefined;

    if (!entry) {
      this.stats.misses++;
      return null;
    }

    // 檢查是否過期
    if (Date.now() > entry.expiresAt) {
      this.removeLocal(key);
      this.stats.misses++;
      return null;
    }

    // LRU: 讀取時提升為最近使用，避免熱點被錯誤淘汰
    this.cache.delete(key);
    this.cache.set(key, entry as CacheEntry<unknown>);

    this.stats.hits++;
    return entry.value;
  }

  /**
   * 刪除快取項目
   */
  getKeyEpoch(key: string): number {
    return this.keyEpochs.get(key)?.epoch ?? this.epochFloor;
  }

  // NI：只清本機，Redis 批次刪除由呼叫端一次處理（避免逐 key 往返）
  private deleteLocalOnly(key: string): void {
    if (key.startsWith("lookup:viewer:")) {
      this.keyEpochs.set(key, { epoch: ++this.epochSeq, updatedAt: Date.now() });
    }
    this.invalidateFillsForKey(key);
    this.removeLocal(key);
  }

  delete(key: string): void {
    this.deleteLocalOnly(key);

    if (this.redisEnabled) {
      // 第 6 輪審查 NX：Redis DEL 前要先同步世代（一次往返），空窗內新 fill
      // 可能讀到舊值回填 L1 且之後沒人清；DEL 完成後再清一次本機。
      // 誤清空窗後的新鮮值只是多一次 miss，不影響正確性。
      void redisDeleteKey(key)
        .then(() => this.deleteLocalOnly(key))
        .catch((err) =>
          logger.warn("Cache", `Redis deleteKey failed for key ${redactCacheKeyForLog(key)}`, err)
        );
    }
  }

  /**
   * 清除所有快取
   */
  clear(): void {
    const keysSnapshot = this.clearLocal();

    if (this.redisEnabled) {
      if (keysSnapshot.length > 0) {
        // NX：同 delete，DEL 完成後再清一次，擋空窗回填的舊值
        void redisDeleteKeys(keysSnapshot)
          .then(() => {
            for (const key of keysSnapshot) {
              this.deleteLocalOnly(key);
            }
          })
          .catch((err) =>
            logger.warn("Cache", `Redis clear (deleteKeys ${keysSnapshot.length}) failed`, err)
          );
      }

      if (CACHE_CLEAR_REDIS_NAMESPACE) {
        void redisDeleteByPrefix("")
          .then(() => this.clearLocal())
          .catch((err) =>
            logger.warn("Cache", "Redis clear namespace (deleteByPrefix) failed", err)
          );
      }
    }
  }

  /**
   * 只清本機 L1 快取，不動 Redis L2。
   * 第 6 輪審查 BZ：記憶體壓力只需釋放本 process 的 heap；刪 Redis 不省本機記憶體，
   * 反而讓其他實例與重啟後全面 cache miss、回源 DB/Twitch 放大負載。
   * @returns 清除前的本機 key 快照
   */
  clearLocal(): string[] {
    const keysSnapshot = Array.from(this.cache.keys());
    this.invalidateFillsMatching(() => true);
    // PT：全面清除也要推進 lookup epoch，進行中的 lookup 不得把清除前
    // 查到的值寫回（同 GP/PR 防護；含已不在 L1 但有 epoch 記錄的 key）
    // RQ：epochFloor 取代逐 key 寫入，避免 keyEpochs 無界累積
    this.epochFloor = ++this.epochSeq;
    this.keyEpochs.clear();

    this.cache.clear();
    this.expiryBuckets.clear();
    this.keyToExpiryBucket.clear();
    this.pendingPromises.clear();
    this.currentMemoryUsage = 0;
    this.stats.itemCount = 0;
    this.stats.memoryUsage = 0;
    this.tagIndex.clear();
    this.prefixIndex.clear();
    return keysSnapshot;
  }

  /**
   * 依據前綴模式刪除多個快取項目
   * @param pattern 前綴模式（例如 "revenue:streamerId:"）
   * @returns 刪除的項目數量
   */
  deletePattern(pattern: string): number {
    return this.deletePatternTracked(pattern).count;
  }

  // RC：可 await 版本，prewarm 等 prefix 刪除完成才暖（SCAN 晚完成
  // 會刪掉剛暖好的值）
  deletePatternTracked(pattern: string, localOnly = false): { count: number; done: Promise<void> } {
    this.invalidateFillsMatching((key) => key.startsWith(pattern));
    const indexedKeys = this.prefixIndex.get(pattern);
    const candidateKeys = indexedKeys ? Array.from(indexedKeys) : Array.from(this.cache.keys());

    let count = 0;
    for (const key of candidateKeys) {
      if (key.startsWith(pattern)) {
        this.deleteLocalOnly(key);
        count++;
      }
    }

    let done: Promise<void> = Promise.resolve();
    if (this.redisEnabled && !localOnly) {
      // NX：同 delete，DEL 完成後再掃一次本機，擋空窗回填的舊值
      done = redisDeleteByPrefix(pattern)
        .then((): void => {
          for (const key of Array.from(this.cache.keys())) {
            if (key.startsWith(pattern)) {
              this.deleteLocalOnly(key);
            }
          }
        })
        .catch((err) =>
          logger.warn(
            "Cache",
            `Redis deleteByPrefix failed for pattern ${redactCacheKeyForLog(pattern)}`,
            err
          )
        );
    }

    return { count, done };
  }

  /**
   * 刪除特定實況主的所有收益相關快取
   * @param streamerId 實況主 ID
   */
  // QS：回傳 Promise，prewarm 呼叫端等失效完成再暖快取（否則 fill 被
  // 進行中失效預標、永遠寫不進去）
  deleteRevenueCache(streamerId: string): Promise<void> {
    // RG：revenue key 全帶 streamer tag，Redis 由 invalidateTag 清，
    // 不再全 keyspace prefix SCAN；本機仍清 prefix
    const { count: deleted, done: prefixDone } = this.deletePatternTracked(
      `revenue:${streamerId}:`,
      true
    );
    // RE：invalidateTag 失敗不可讓 Promise.all 提早 resolve，prefix
    // 刪除仍須等完（prewarm 不被晚完成 SCAN 刪掉）
    const done = Promise.all([
      prefixDone,
      this.invalidateTag(`streamer:${streamerId}`).catch((err) =>
        logger.warn(
          "Cache",
          `invalidateTag failed for ${redactCacheKeyForLog(`streamer:${streamerId}`)}`,
          err
        )
      ),
    ]).then((): void => undefined);
    if (deleted > 0) {
      logger.debug("Cache", `Deleted ${deleted} revenue cache entries for streamer ${streamerId}`);
    }
    return done;
  }

  /**
   * 取得或設定（防止快取擊穿機制）
   * 如果多個請求同時要求同一個 Key，只會執行一次 factory
   */
  async getOrSet<T>(
    key: string,
    factory: () => Promise<T>,
    ttlSeconds: number = 300,
    options: CacheSetOptions = {}
  ): Promise<T> {
    return this.getOrSetWithTags(key, factory, ttlSeconds, [], options);
  }

  async getOrSetWithTags<T>(
    key: string,
    factory: () => Promise<T>,
    ttlSeconds: number = 300,
    tags: string[] = [],
    options: CacheSetOptions = {}
  ): Promise<T> {
    const cached = this.get<T>(key);
    if (cached !== null) {
      return cached;
    }

    const pending = this.pendingPromises.get(key);
    if (pending) {
      return pending as Promise<T>;
    }

    // local miss 後、第一個 await 前同步登記 token 與 pending。fill 期間若有
    // explicit set/delete/invalidate，token 會失效且 pending 被移除：舊結果不
    // 寫回快取，失效後的新呼叫者也不會合併到舊 fill。
    const token = this.registerFill(key, tags);
    let resolvePromise!: (value: T) => void;
    let rejectPromise!: (error: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    // OP：失效進行中開始的 fill（token 預先標失效）不登記 pending，
    // 否則失效完成後的新請求會合併進來拿到已刪除舊值，違反
    // read-your-writes；它只服務本次呼叫者。
    if (!token.invalidated) {
      this.pendingPromises.set(key, promise as Promise<unknown>);
    }

    void (async () => {
      try {
        // OB：fill 開始先讀 tag version，之後的失效都會讓寫回被擋
        if (this.redisEnabled && !options.localOnly && tags.length > 0) {
          const versions = await redisGetTagVersions(tags);
          if (versions === "unavailable") {
            token.tagVersionsUnavailable = true;
          } else {
            token.tagVersions = versions;
          }
        }
        if (this.redisEnabled && !options.localOnly) {
          const redisCached = await redisGetJsonWithTtl<T>(key);
          if (redisCached !== null) {
            this.stats.hits++;
            // MW：本機 TTL 不超過 Redis 剩餘 TTL
            resolvePromise(
              await this.commitFill(
                key,
                token,
                redisCached.value,
                Math.min(ttlSeconds, redisCached.ttlSeconds),
                tags,
                { localOnly: true, redisBackfill: true }
              )
            );
            return;
          }

          const lockToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          const { state: lockState, lockKey: acquiredLockKey } = await redisAcquireLock(
            key,
            lockToken,
            this.redisLockTtlMs
          );

          if (lockState === "held") {
            for (let i = 0; i < this.redisWaitRetries; i++) {
              await new Promise((resolve) => setTimeout(resolve, this.redisWaitIntervalMs));
              const waited = await redisGetJsonWithTtl<T>(key);
              if (waited !== null) {
                this.stats.hits++;
                resolvePromise(
                  await this.commitFill(
                    key,
                    token,
                    waited.value,
                    Math.min(ttlSeconds, waited.ttlSeconds),
                    tags,
                    { localOnly: true, redisBackfill: true }
                  )
                );
                return;
              }
            }
          } else if (lockState === "acquired") {
            try {
              const value = await factory();
              resolvePromise(await this.commitFill(key, token, value, ttlSeconds, tags, options));
              return;
            } catch (error) {
              logger.warn("Cache", `Factory failed for key: ${redactCacheKeyForLog(key)}`);
              throw error;
            } finally {
              if (acquiredLockKey) await redisReleaseLock(acquiredLockKey, lockToken); // PZ：用取鎖時的 lockKey
            }
          }
        }

        const value = await factory();
        resolvePromise(await this.commitFill(key, token, value, ttlSeconds, tags, options));
      } catch (error) {
        rejectPromise(error);
      } finally {
        this.unregisterFill(key, token);
        if (this.pendingPromises.get(key) === (promise as Promise<unknown>)) {
          this.pendingPromises.delete(key);
        }
      }
    })();

    return promise;
  }

  async invalidateTag(tag: string): Promise<number> {
    // OO：同步登記進行中失效，期間新開始的 fill 不寫快取（見 registerFill）
    this.activeInvalidations.set(tag, (this.activeInvalidations.get(tag) ?? 0) + 1);
    try {
      return await this.invalidateTagInner(tag);
    } finally {
      // OP：失效期間開始、快照外 key 的 fill pending 一併清掉，
      // 失效完成後的新請求重跑 factory 不合併舊 fill。
      this.invalidateFillsMatching((_key, token) => token.tags.includes(tag));
      const remaining = (this.activeInvalidations.get(tag) ?? 1) - 1;
      if (remaining <= 0) {
        this.activeInvalidations.delete(tag);
      } else {
        this.activeInvalidations.set(tag, remaining);
      }
    }
  }

  private async invalidateTagInner(tag: string): Promise<number> {
    // key 尚未進 tagIndex 時也要先讓帶此 tag 的 in-flight fill 失效，
    // 不能等 redisTagGetKeys 回來才處理。
    this.invalidateFillsMatching((_key, token) => token.tags.includes(tag));

    // 第 6 輪審查 OB：先 INCR tag version，讓他實例 in-flight fill 的
    // 寫回被 Lua 擋下；刪完後再 INCR 一次，擋 INCR→DEL 空窗內讀到
    // 舊值又回填 L1 的 fill（其 version 比對會看到第二次 INCR）。
    // PH：每次失效一筆唯一標記，漏 end 自行到期不續命
    const markerId = randomUUID();
    if (this.redisEnabled) {
      await redisBumpTagVersion(tag, "begin", markerId);
    }

    const localKeys = Array.from(this.tagIndex.get(tag) || []);
    let remoteKeys: string[] = [];

    if (this.redisEnabled) {
      remoteKeys = await redisTagGetKeys(tag);
    }

    const keys = Array.from(new Set([...localKeys, ...remoteKeys]));
    for (const key of keys) {
      this.deleteLocalOnly(key);
    }
    if (this.redisEnabled && keys.length > 0) {
      await redisDeleteKeys(keys);
    }

    // 第 6 輪審查 HG：不整組刪 tagIndex/ZSET，等待期間新寫入的 key
    // 會脫離索引；快照內的 key 已由 delete→removeLocal 逐一移除
    if (this.redisEnabled) {
      await redisTagDelete(tag, keys);
    }

    // 第 6 輪審查 NX：DEL 前的世代同步空窗內，新 fill 可能讀到 Redis 舊值
    // 回填 L1；失效完成後再清一次快照 key，否則已刪除資料（如清除訊息/
    // 刪帳後的統計）會在本機活到 TTL 到期。誤清新鮮值只是多一次 miss。
    for (const key of keys) {
      this.deleteLocalOnly(key);
    }

    if (this.redisEnabled) {
      await redisBumpTagVersion(tag, "end", markerId);
    }

    return keys.length;
  }

  async invalidateTags(tags: string[]): Promise<number> {
    const uniqueTags = Array.from(new Set(tags.filter(Boolean)));
    if (uniqueTags.length === 0) {
      return 0;
    }

    let invalidated = 0;
    for (const tag of uniqueTags) {
      invalidated += await this.invalidateTag(tag);
    }

    return invalidated;
  }

  /**
   * 獲取快取統計
   */
  getStats(): CacheStats {
    const total = this.stats.hits + this.stats.misses;
    const hitRate = total > 0 ? Math.round((this.stats.hits / total) * 100 * 100) / 100 : 0;

    return {
      ...this.stats,
      size: this.cache.size,
      itemCount: this.cache.size,
      memoryUsage: this.currentMemoryUsage,
      pendingRequests: this.pendingPromises.size,
      hitRate,
    };
  }

  /**
   * 清理過期項目
   */
  private cleanup(maxScanEntries: number = Number.POSITIVE_INFINITY): void {
    const now = Date.now();
    let cleaned = 0;
    let scanned = 0;

    const expiredBucketKeys: number[] = [];
    for (const bucketKey of this.expiryBuckets.keys()) {
      if (bucketKey * 1000 <= now) {
        expiredBucketKeys.push(bucketKey);
      }
    }

    for (const bucketKey of expiredBucketKeys) {
      if (scanned >= maxScanEntries) {
        break;
      }

      const bucket = this.expiryBuckets.get(bucketKey);
      if (!bucket) {
        continue;
      }

      for (const key of Array.from(bucket)) {
        if (scanned >= maxScanEntries) {
          break;
        }

        scanned += 1;
        const entry = this.cache.get(key);
        if (entry && now > entry.expiresAt) {
          this.removeLocal(key);
          cleaned++;
        } else if (!entry) {
          bucket.delete(key);
        }
      }

      if (bucket.size === 0) {
        this.expiryBuckets.delete(bucketKey);
      }
    }

    if (this.currentMemoryUsage > this.maxMemoryBytes * HIGH_PRESSURE_RATIO) {
      const targetBytes = Math.floor(this.maxMemoryBytes * TARGET_PRESSURE_RATIO);
      this.evictToTargetUsage(targetBytes);
    }

    // PP：keyEpochs 只增不刪會隨 viewer 數無限累積；超過 1 小時未更新的
    // epoch 已不可能有進行中的 lookup 讀取（DB 查詢遠短於 1 小時），可安全移除。
    for (const [key, entry] of this.keyEpochs) {
      if (now - entry.updatedAt > 60 * 60 * 1000) {
        this.keyEpochs.delete(key);
      }
    }

    if (cleaned > 0) {
      logger.debug("Cache", `Cleaned up ${cleaned} expired items`);
    }
  }

  private evictToTargetUsage(targetBytes: number): void {
    while (this.currentMemoryUsage > targetBytes && this.cache.size > 0) {
      this.evictOldest();
    }
  }

  /**
   * LRU: 移除最舊的項目
   */
  private evictOldest(): void {
    const firstKey = this.cache.keys().next().value;
    if (firstKey) {
      this.removeLocal(firstKey);
    }
  }

  /**
   * 估算物件大小（bytes）
   * 使用低成本分層估算策略，避免 JSON.stringify 造成高 CPU 開銷
   */
  private estimateSize(value: unknown): number {
    return this.estimateSizeInternal(value, 0, new WeakSet<object>());
  }

  private trackKeyIndexes(key: string): void {
    // 第 6 輪審查 DS N2/JQ：lookup sentinel 不建 prefix 索引
    if (key.startsWith(UNINDEXED_KEY_PREFIX)) {
      return;
    }

    const prefixes = this.getKeyPrefixes(key);
    for (const prefix of prefixes) {
      const bucket = this.prefixIndex.get(prefix) || new Set<string>();
      bucket.add(key);
      this.prefixIndex.set(prefix, bucket);
    }
  }

  private untrackKeyIndexes(key: string): void {
    if (key.startsWith(UNINDEXED_KEY_PREFIX)) {
      return;
    }

    const prefixes = this.getKeyPrefixes(key);
    for (const prefix of prefixes) {
      const bucket = this.prefixIndex.get(prefix);
      if (!bucket) {
        continue;
      }

      bucket.delete(key);
      if (bucket.size === 0) {
        this.prefixIndex.delete(prefix);
      }
    }
  }

  private toExpiryBucket(expiresAt: number): number {
    return Math.floor(expiresAt / 1000);
  }

  private trackExpiry(key: string, expiresAt: number): void {
    const bucketKey = this.toExpiryBucket(expiresAt);
    const bucket = this.expiryBuckets.get(bucketKey) || new Set<string>();
    bucket.add(key);
    this.expiryBuckets.set(bucketKey, bucket);
    this.keyToExpiryBucket.set(key, bucketKey);
  }

  private untrackExpiry(key: string): void {
    const bucketKey = this.keyToExpiryBucket.get(key);
    if (typeof bucketKey !== "number") {
      return;
    }

    const bucket = this.expiryBuckets.get(bucketKey);
    if (bucket) {
      bucket.delete(key);
      if (bucket.size === 0) {
        this.expiryBuckets.delete(bucketKey);
      }
    }

    this.keyToExpiryBucket.delete(key);
  }

  private getKeyPrefixes(key: string): string[] {
    const prefixes: string[] = [];
    let index = key.indexOf(":");

    while (index !== -1) {
      prefixes.push(key.slice(0, index + 1));
      index = key.indexOf(":", index + 1);
    }

    return prefixes;
  }

  private estimateSizeInternal(value: unknown, depth: number, seen: WeakSet<object>): number {
    if (value === null || value === undefined) return 16;

    const valueType = typeof value;
    if (valueType === "boolean") return 16;
    if (valueType === "number") return 16;
    if (valueType === "bigint") return 16;
    if (valueType === "string") return 40 + (value as string).length * 2;
    if (valueType === "symbol" || valueType === "function") return 32;

    if (depth >= ESTIMATE_MAX_DEPTH) {
      return 256;
    }

    if (!(value instanceof Object)) {
      return 64;
    }

    if (seen.has(value)) {
      return 64;
    }
    seen.add(value);

    if (value instanceof Date) {
      return 24;
    }

    if (Array.isArray(value)) {
      const sampled = value.slice(0, ESTIMATE_MAX_ITEMS);
      const sampledSize = sampled.reduce(
        (acc, item) => acc + this.estimateSizeInternal(item, depth + 1, seen),
        32
      );
      if (value.length <= ESTIMATE_MAX_ITEMS) {
        return sampledSize;
      }

      const avg =
        sampled.length > 0 ? Math.max(Math.floor((sampledSize - 32) / sampled.length), 8) : 16;
      return sampledSize + (value.length - sampled.length) * avg;
    }

    if (value instanceof Map) {
      let size = 80;
      let counted = 0;
      for (const [key, mapValue] of value.entries()) {
        if (counted >= ESTIMATE_MAX_ITEMS) {
          size += (value.size - counted) * 64;
          break;
        }
        size += this.estimateSizeInternal(key, depth + 1, seen);
        size += this.estimateSizeInternal(mapValue, depth + 1, seen);
        counted += 1;
      }
      return size;
    }

    if (value instanceof Set) {
      let size = 64;
      let counted = 0;
      for (const setValue of value.values()) {
        if (counted >= ESTIMATE_MAX_ITEMS) {
          size += (value.size - counted) * 48;
          break;
        }
        size += this.estimateSizeInternal(setValue, depth + 1, seen);
        counted += 1;
      }
      return size;
    }

    const entries = Object.entries(value as Record<string, unknown>);
    let size = 64;

    const sampledEntries = entries.slice(0, ESTIMATE_MAX_ITEMS);
    for (const [key, nestedValue] of sampledEntries) {
      size += 40 + key.length * 2;
      size += this.estimateSizeInternal(nestedValue, depth + 1, seen);
    }

    if (entries.length > ESTIMATE_MAX_ITEMS) {
      const sampledAvg =
        sampledEntries.length > 0
          ? Math.max(Math.floor((size - 64) / sampledEntries.length), 24)
          : 24;
      size += (entries.length - sampledEntries.length) * sampledAvg;
    }

    return size;
  }

  getMaxMemoryBytes(): number {
    return this.maxMemoryBytes;
  }

  /**
   * 重置統計（但保留快取資料）
   */
  resetStats(): void {
    this.stats.hits = 0;
    this.stats.misses = 0;
  }
}

// 導出單例
// P0 Optimization: 提升生產環境快取至 30MB，改善命中率從 40% 至 75-85%
export const cacheManager = new CacheManager(
  process.env.NODE_ENV === "production" ? 50 : 30 // 生產環境 50MB，開發環境 30MB
);

// 預定義的快取鍵生成器
export const CacheKeys = {
  // 觀眾相關
  viewerChannels: (viewerId: string) => `viewer:${viewerId}:channels`,
  viewerStats: (viewerId: string, channelId: string, days: number) =>
    `viewer:${viewerId}:channel:${channelId}:stats:${days}d`,
  viewerLifetimeStats: (viewerId: string, channelId: string) =>
    `viewer:${viewerId}:channel:${channelId}:lifetime`,

  // 頻道相關
  channelInfo: (channelId: string) => `channel:${channelId}:info`,
  channelLiveStatus: (channelId: string) => `channel:${channelId}:live`,

  // 主播收益相關（較短的 TTL）
  revenueOverview: (streamerId: string) => `revenue:${streamerId}:overview`,
  revenueSubscriptions: (streamerId: string, days: number) => `revenue:${streamerId}:subs:${days}d`,
  revenueBits: (streamerId: string, days: number) => `revenue:${streamerId}:bits:${days}d`,

  // 系統快取
  liveChannels: () => "system:live_channels",
  monitoredChannels: () => "system:monitored_channels",
};

// 預定義的 TTL（秒）- 針對 0.5GB RAM 環境優化
export const CacheTTL = {
  SHORT: 30, // 30 秒 - 即時資料（從 60 秒降低）
  MEDIUM: 180, // 3 分鐘 - 一般資料（從 300 秒降低）
  LONG: 600, // 10 分鐘 - 較穩定的資料（從 1800 秒降低）
  VERY_LONG: 1800, // 30 分鐘 - 很少變動的資料（從 3600 秒降低）
};

const DEFAULT_CACHE_TTL_MEDIUM_PRESSURE_PERCENT = 60;
const DEFAULT_CACHE_TTL_HIGH_PRESSURE_PERCENT = 80;
const DEFAULT_CACHE_TTL_MEDIUM_FACTOR = 0.75;
const DEFAULT_CACHE_TTL_HIGH_FACTOR = 0.5;
const DEFAULT_CACHE_TTL_MIN_SECONDS = 15;

function parsePositiveNumber(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    logger.warn("CacheManager", `Invalid numeric env value '${value}', fallback to ${fallback}`);
    return fallback;
  }
  return parsed;
}

function parseRatio(value: string | undefined, fallback: number): number {
  const parsed = parsePositiveNumber(value, fallback);
  if (parsed > 1) {
    logger.warn(
      "CacheManager",
      `Invalid ratio env value '${value}', expected 0-1, fallback to ${fallback}`
    );
    return fallback;
  }
  return parsed;
}

const CACHE_TTL_MEDIUM_PRESSURE_PERCENT = parsePositiveNumber(
  process.env.CACHE_TTL_MEDIUM_PRESSURE_PERCENT,
  DEFAULT_CACHE_TTL_MEDIUM_PRESSURE_PERCENT
);
const CACHE_TTL_HIGH_PRESSURE_PERCENT = parsePositiveNumber(
  process.env.CACHE_TTL_HIGH_PRESSURE_PERCENT,
  DEFAULT_CACHE_TTL_HIGH_PRESSURE_PERCENT
);
const CACHE_TTL_MEDIUM_FACTOR = parseRatio(
  process.env.CACHE_TTL_MEDIUM_FACTOR,
  DEFAULT_CACHE_TTL_MEDIUM_FACTOR
);
const CACHE_TTL_HIGH_FACTOR = parseRatio(
  process.env.CACHE_TTL_HIGH_FACTOR,
  DEFAULT_CACHE_TTL_HIGH_FACTOR
);
const CACHE_TTL_MIN_SECONDS = parsePositiveNumber(
  process.env.CACHE_TTL_MIN_SECONDS,
  DEFAULT_CACHE_TTL_MIN_SECONDS
);
const CACHE_ADAPTIVE_TTL_ENABLED =
  (process.env.CACHE_ADAPTIVE_TTL_ENABLED || "false").toLowerCase() === "true";

/**
 * 根據快取壓力動態調整 TTL
 * 注意：壓力基準是 cacheManager 的容量上限（maxMemoryBytes），不是進程總記憶體。
 * 這可確保壓力計算與實際快取上限一致。
 */
export function getAdaptiveTTL(baseTTL: number, cacheManager: CacheManager): number {
  if (!CACHE_ADAPTIVE_TTL_ENABLED) {
    return baseTTL;
  }

  if (!Number.isFinite(baseTTL) || baseTTL <= 0) {
    return baseTTL;
  }

  const stats = cacheManager.getStats();
  const maxCacheBytes = cacheManager.getMaxMemoryBytes();
  if (!Number.isFinite(maxCacheBytes) || maxCacheBytes <= 0) {
    return baseTTL;
  }

  const cacheUsagePercent = Math.min(100, (stats.memoryUsage / maxCacheBytes) * 100);
  const minTTL = Math.min(baseTTL, CACHE_TTL_MIN_SECONDS);

  // 高快取壓力：縮短 TTL（預設 50%）
  if (cacheUsagePercent > CACHE_TTL_HIGH_PRESSURE_PERCENT) {
    return Math.max(minTTL, Math.floor(baseTTL * CACHE_TTL_HIGH_FACTOR));
  }
  // 中等快取壓力：縮短 TTL（預設 25%）
  if (cacheUsagePercent > CACHE_TTL_MEDIUM_PRESSURE_PERCENT) {
    return Math.max(minTTL, Math.floor(baseTTL * CACHE_TTL_MEDIUM_FACTOR));
  }
  // 正常情況
  return baseTTL;
}
