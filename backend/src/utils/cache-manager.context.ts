/**
 * 快取共享狀態與本機原語（ADY 自 cache-manager 拆出，比照 ADN context 模式）：
 * L1 Map 與 expiry/tag/prefix 索引、記憶體帳、統計、fill 登記表、lookup epoch。
 * fill 協調（cache-manager.fill）與失效（cache-manager.invalidation）只透過
 * 本 context 操作狀態；公開 API 由 cache-manager facade 委派，呼叫端零修改。
 * 本檔欄位為內部共用，不經 facade 匯出。
 */
import { VIEWER_LOOKUP_KEY_PREFIX } from "../constants";
import { estimateSize } from "./cache-manager.estimate";
import type { CacheFillRegistry } from "./cache-manager.fill-registry";
import type { CacheEntry, CacheSetOptions, CacheStats } from "./cache-manager.types";
import { redactCacheKeyForLog } from "./log-hash";
import { logger } from "./logger";
import { isRedisReady, redisSetJson, redisTagAddKeys } from "./redis-client";

const CLEANUP_SCAN_LIMIT = 1000;
const HIGH_PRESSURE_RATIO = 0.9;
const TARGET_PRESSURE_RATIO = 0.75;
// 每個 entry 除 value 外的固定開銷估計（Map entry、CacheEntry 物件、
// expiry/tag 索引等），加上 key 字串本身 key.length*2，讓 maxMemoryBytes
// 上限也管得住大量小 entry。
const ENTRY_OVERHEAD_BYTES = 300;
// 大量、只以完整 key 刪除的 lookup sentinel 不建 prefix 索引；
// deletePattern 對 "lookup:" 前綴本就會索引未命中而全掃。
const UNINDEXED_KEY_PREFIX = "lookup:";

export class CacheManagerContext {
  readonly cache: Map<string, CacheEntry<unknown>>;
  private expiryBuckets: Map<number, Set<string>>;
  private keyToExpiryBucket: Map<string, number>;
  readonly stats: CacheStats;
  readonly maxMemoryBytes: number;
  private currentMemoryUsage: number;
  // delete 世代。getOrSetWithTags 外的「讀 DB 後 set」路徑
  // （viewer lookup sentinel）用它防失效被舊寫入蓋掉
  private keyEpochs: Map<string, { epoch: number; updatedAt: number }>;
  // epoch 用實例層級單調序號，cleanup 刪除後重建也不會重用舊值（防 ABA）
  private epochSeq = 0;
  private epochFloor = 0;
  /** 動態判斷 Redis 是否已連線 */
  get redisEnabled(): boolean {
    return isRedisReady();
  }
  readonly tagIndex: Map<string, Set<string>>;
  readonly prefixIndex: Map<string, Set<string>>;
  private readonly cleanupScanLimit = CLEANUP_SCAN_LIMIT;

  constructor(
    private readonly registry: CacheFillRegistry,
    maxMemoryMB: number = 50
  ) {
    this.cache = new Map();
    this.expiryBuckets = new Map();
    this.keyToExpiryBucket = new Map();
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

    // 平衡 CPU 與記憶體：每 5 分鐘清理一次
    const cleanupInterval = setInterval(() => this.cleanup(), 5 * 60 * 1000);

    // Don't prevent Node.js from exiting
    if (cleanupInterval.unref) {
      cleanupInterval.unref();
    }
  }

  /**
   * 設定快取項目
   */
  setInternal<T>(
    key: string,
    value: T,
    ttlSeconds: number = 300,
    tags: string[] = [],
    options: CacheSetOptions = {}
  ): void {
    // 容量計入 key 與每筆固定開銷，不只 value
    const size = estimateSize(value) + key.length * 2 + ENTRY_OVERHEAD_BYTES;

    if (this.currentMemoryUsage > this.maxMemoryBytes * HIGH_PRESSURE_RATIO) {
      this.cleanup(this.cleanupScanLimit);
    }

    // 如果單個項目超過最大記憶體限制的 25%，拒絕快取，避免單一項目擠掉全部
    if (size > this.maxMemoryBytes * 0.25) {
      // 拒絕寫入前先移除同 key 舊值，呼叫端以為已覆寫時不續供舊值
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

    // 覆寫時沿用舊 entry 的 tags（tagIndex 原本就不會因覆寫而移除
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
          // 帶上 TTL，Redis tag 索引據此清掉過期成員並設定自身 TTL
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
    this.registry.invalidateFillsForKey(key);
    this.setInternal(key, value, ttlSeconds, [], options);
  }

  setWithTags<T>(
    key: string,
    value: T,
    ttlSeconds: number = 300,
    tags: string[] = [],
    options: CacheSetOptions = {}
  ): void {
    this.registry.invalidateFillsForKey(key);
    this.setInternal(key, value, ttlSeconds, tags, options);
  }

  removeLocal(key: string): void {
    const entry = this.cache.get(key);
    if (entry) {
      this.currentMemoryUsage -= entry.size;
      this.cache.delete(key);
      this.untrackKeyIndexes(key);
      this.untrackExpiry(key);
      this.stats.itemCount = this.cache.size;
      this.stats.memoryUsage = this.currentMemoryUsage;
    }

    // 只處理 entry 自己的 tags（O(該 entry 的 tag 數)），不再每次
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

  /** lookup key 的 delete 世代（見 keyEpochs 欄位註解） */
  getKeyEpoch(key: string): number {
    return this.keyEpochs.get(key)?.epoch ?? this.epochFloor;
  }

  // 只清本機，Redis 批次刪除由呼叫端一次處理（避免逐 key 往返）
  deleteLocalOnly(key: string): void {
    if (key.startsWith(VIEWER_LOOKUP_KEY_PREFIX)) {
      this.keyEpochs.set(key, { epoch: ++this.epochSeq, updatedAt: Date.now() });
    }
    this.registry.invalidateFillsForKey(key);
    this.removeLocal(key);
  }

  /**
   * 只清本機 L1 快取，不動 Redis L2。
   * 記憶體壓力只需釋放本 process 的 heap；刪 Redis 不省本機記憶體，
   * 反而讓其他實例與重啟後全面 cache miss、回源 DB/Twitch 放大負載。
   * @returns 清除前的本機 key 快照
   */
  clearLocal(): string[] {
    const keysSnapshot = Array.from(this.cache.keys());
    this.registry.invalidateFillsMatching(() => true);
    // 全面清除也要推進 lookup epoch，進行中的 lookup 不得把清除前
    // 查到的值寫回（同 GP/PR 防護；含已不在 L1 但有 epoch 記錄的 key）
    // epochFloor 取代逐 key 寫入，避免 keyEpochs 無界累積
    this.epochFloor = ++this.epochSeq;
    this.keyEpochs.clear();

    this.cache.clear();
    this.expiryBuckets.clear();
    this.keyToExpiryBucket.clear();
    this.registry.pendingPromises.clear();
    this.currentMemoryUsage = 0;
    this.stats.itemCount = 0;
    this.stats.memoryUsage = 0;
    this.tagIndex.clear();
    this.prefixIndex.clear();
    return keysSnapshot;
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
      pendingRequests: this.registry.pendingPromises.size,
      hitRate,
    };
  }

  /**
   * 清理過期項目
   */
  cleanup(maxScanEntries: number = Number.POSITIVE_INFINITY): void {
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

    // keyEpochs 只增不刪會隨 viewer 數無限累積；超過 1 小時未更新的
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

  private trackKeyIndexes(key: string): void {
    // lookup sentinel 不建 prefix 索引（見 UNINDEXED_KEY_PREFIX）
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
