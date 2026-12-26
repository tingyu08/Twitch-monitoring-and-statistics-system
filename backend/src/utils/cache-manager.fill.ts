/**
 * 快取 fill 協調（自 cache-manager 拆出）：getOrSetWithTags 防擊穿、Redis 鎖等待、
 * tag version 比對寫回。同步登記語意與原實作逐字相同：local miss 後、第一個
 * await 前同步 registerFill + 登記 pending；非 tag/無 Redis 路徑 commitFill
 * 同步 setInternal，不多加 await 微任務空窗。
 */
import type { CacheManagerContext } from "./cache-manager.context";
import type { CacheFillRegistry } from "./cache-manager.fill-registry";
import type { CacheEntry, CacheSetOptions, FillToken } from "./cache-manager.types";
import { redactCacheKeyForLog } from "./log-hash";
import { logger } from "./logger";
import {
  redisAcquireLock,
  redisGetJsonWithTtl,
  redisGetTagVersions,
  redisReleaseLock,
  redisSetJsonForFill,
} from "./redis-client";

export class CacheFillCoordinator {
  private readonly redisLockTtlMs = 15000;
  private readonly redisWaitRetries = 8;
  private readonly redisWaitIntervalMs = 120;

  constructor(
    private readonly ctx: CacheManagerContext,
    private readonly registry: CacheFillRegistry
  ) {}

  private async commitFill<T>(
    key: string,
    token: FillToken,
    value: T,
    ttlSeconds: number,
    tags: string[],
    options: CacheSetOptions = {}
  ): Promise<T> {
    if (token.invalidated) {
      const existing = this.ctx.cache.get(key) as CacheEntry<T> | undefined;
      if (existing && Date.now() <= existing.expiresAt) {
        return existing.value;
      }
      return value;
    }

    if (options.shouldCache && !options.shouldCache(value)) {
      return value;
    }

    // 拆分：帶 tag 且 Redis 啟用時整段交給 commitTaggedFill，檢查與
    // setInternal 在同一 helper 內相鄰執行；其餘路徑維持本函式內同步寫入，
    // 不多加 await 微任務空窗（空窗內 delete/set 會被舊 fill 蓋回）。
    if (tags.length > 0 && this.ctx.redisEnabled) {
      await this.commitTaggedFill(key, token, value, ttlSeconds, tags, options);
      return value;
    }
    this.ctx.setInternal(key, value, ttlSeconds, tags, options);
    if (!options.localOnly) {
      options.onFillCommitted?.(value);
    }
    return value;
  }

  // 帶 tag 的 fill 寫回 Redis 前原子比對 tag version。
  // 期間任何實例 invalidateTag 都會 INCR version，舊值不寫 Redis、
  // 不寫 L1（只回傳給本次呼叫者）。version 未知時 fail-closed：
  // 非 localOnly 者 L1/Redis 皆不寫（Redis 熔斷 unavailable 例外，
  // 短 TTL 上限 30 秒只寫 L1）；localOnly 的 Redis 命中回填不寫 L1，
  // 一般 localOnly 寫入照常寫 L1。Redis 命中回填 L1（localOnly 且有
  // version）則重讀 version 比對，失效空窗讀到的舊值不回填。
  private async commitTaggedFill<T>(
    key: string,
    token: FillToken,
    value: T,
    ttlSeconds: number,
    tags: string[],
    options: CacheSetOptions
  ): Promise<void> {
    if (options.localOnly) {
      if (!token.tagVersions) {
        // Redis 命中回填時 tag version 未知（讀取失敗）屬 fail-open，
        // 失效空窗舊值會不比對就回填 L1；fail-closed 只回傳值。
        if (!options.redisBackfill) {
          this.ctx.setInternal(key, value, ttlSeconds, tags, options);
        }
        return;
      }
      const current = await redisGetTagVersions(tags);
      if (
        !current ||
        current === "unavailable" ||
        current.some((version, i) => version !== token.tagVersions?.[i])
      ) {
        return;
      }
      // await 期間世代 adopt 的 clearLocal 會把 token
      // 標失效（世代 bump 不 INCR tag version，比對仍通過），不重查
      // 就會把舊值寫回剛清完的 L1 活到 TTL。與 Lua 分支對齊重查。
      if (token.invalidated) {
        return;
      }
      this.ctx.setInternal(key, value, ttlSeconds, tags, options);
      return;
    }
    if (!token.tagVersions) {
      if (token.tagVersionsUnavailable) {
        // 熔斷期間讀不到 Redis，不會讀到失效中舊值；短 TTL 寫 L1
        // 避免所有請求打 DB；殘留上限 30 秒（恢復不保證清 L1）
        this.ctx.setInternal(key, value, Math.min(ttlSeconds, 30), tags, {
          ...options,
          localOnly: true,
        });
      }
      // version 未知（失效進行中或讀取失敗）fail-closed，L1 也不寫；
      // 否則巢狀 fill 讀到他實例失效中的舊值會在 L1 留滿 TTL（隱私）
      return;
    }
    await this.commitVersionedFill(key, token, value, ttlSeconds, tags, options);
  }

  private async commitVersionedFill<T>(
    key: string,
    token: FillToken,
    value: T,
    ttlSeconds: number,
    tags: string[],
    options: CacheSetOptions
  ): Promise<void> {
    const written = await redisSetJsonForFill(
      key,
      value,
      ttlSeconds,
      tags,
      token.tagVersions ?? []
    );
    if (written === "conflict") {
      return;
    }
    if (written === "error") {
      // Redis 能讀不能寫時重讀 version，相符短 TTL 只寫 L1
      const current = await redisGetTagVersions(tags);
      if (
        !token.invalidated &&
        Array.isArray(current) &&
        current.every((version, i) => version === token.tagVersions?.[i])
      ) {
        this.ctx.setInternal(key, value, Math.min(ttlSeconds, 30), tags, {
          ...options,
          localOnly: true,
        });
      }
      return;
    }
    // Lua 往返期間本機失效可能已發生：Redis 值會被該次失效的
    // tag 索引刪除涵蓋，L1 就不要再寫入舊值。
    if (token.invalidated) {
      return;
    }
    this.ctx.setInternal(key, value, ttlSeconds, tags, { ...options, localOnly: true });
    options.onFillCommitted?.(value);
  }

  /**
   * 取得或設定（防止快取擊穿機制）
   * 同程序多個請求同時要求同一個 Key 時合併為同一次 fill、factory 只跑
   * 一次；例外：tag 失效進行中開始的 fill 不合併，跨實例等 Redis 鎖
   * 重試用盡後也會自行執行 factory。
   */
  async getOrSetWithTags<T>(
    key: string,
    factory: () => Promise<T>,
    ttlSeconds: number = 300,
    tags: string[] = [],
    options: CacheSetOptions<T> = {}
  ): Promise<T> {
    const cached = this.ctx.get<T>(key);
    if (cached !== null) {
      return cached;
    }

    const pending = this.registry.pendingPromises.get(key);
    if (pending) {
      return pending as Promise<T>;
    }

    // local miss 後、第一個 await 前同步登記 token 與 pending。fill 期間若有
    // explicit set/delete/invalidate，token 會失效且 pending 被移除：舊結果不
    // 寫回快取，失效後的新呼叫者也不會合併到舊 fill。
    const token = this.registry.registerFill(key, tags);
    let resolvePromise!: (value: T) => void;
    let rejectPromise!: (error: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    // 失效進行中開始的 fill（token 預先標失效）不登記 pending，
    // 否則失效完成後的新請求會合併進來拿到已刪除舊值，違反
    // read-your-writes；它只服務本次呼叫者。
    if (!token.invalidated) {
      this.registry.pendingPromises.set(key, promise as Promise<unknown>);
    }

    // 測試環境驗證 factory 值 JSON 往返後仍符合 schema：
    // schema 寫錯在 production 會變成無聲永久 miss（讀回永遠
    // parse 失敗），先在測試 log 暴露。只 warn 不 throw，避免
    // 既有測試的假資料形狀直接炸掉。
    const runFactory = async (): Promise<T> => {
      const value = await factory();
      if (process.env.NODE_ENV === "test" && options.schema && !options.localOnly) {
        try {
          const roundTripped: unknown = JSON.parse(JSON.stringify(value) ?? "null");
          const parsed = options.schema.safeParse(roundTripped);
          if (!parsed.success) {
            logger.warn(
              "Cache",
              `factory 值 JSON 往返後不符合快取 schema key=${redactCacheKeyForLog(key)}`
            );
          }
        } catch {
          logger.warn("Cache", `factory 值無法 JSON 序列化 key=${redactCacheKeyForLog(key)}`);
        }
      }
      return value;
    };

    void (async () => {
      try {
        // fill 開始先讀 tag version，之後的失效都會讓寫回被擋
        if (this.ctx.redisEnabled && !options.localOnly && tags.length > 0) {
          const versions = await redisGetTagVersions(tags);
          if (versions === "unavailable") {
            token.tagVersionsUnavailable = true;
          } else {
            token.tagVersions = versions;
          }
        }
        if (this.ctx.redisEnabled && !options.localOnly) {
          const redisCached = options.schema
            ? await redisGetJsonWithTtl(key, options.schema)
            : null;
          if (redisCached !== null) {
            this.ctx.stats.hits++;
            // 本機 TTL 不超過 Redis 剩餘 TTL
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
              const waited = options.schema ? await redisGetJsonWithTtl(key, options.schema) : null;
              if (waited !== null) {
                this.ctx.stats.hits++;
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
              const value = await runFactory();
              resolvePromise(await this.commitFill(key, token, value, ttlSeconds, tags, options));
              return;
            } catch (error) {
              logger.warn("Cache", `Factory failed for key: ${redactCacheKeyForLog(key)}`);
              throw error;
            } finally {
              if (acquiredLockKey) await redisReleaseLock(acquiredLockKey, lockToken); // 用取鎖時的 lockKey
            }
          }
        }

        const value = await runFactory();
        resolvePromise(await this.commitFill(key, token, value, ttlSeconds, tags, options));
      } catch (error) {
        rejectPromise(error);
      } finally {
        this.registry.unregisterFill(key, token);
        if (this.registry.pendingPromises.get(key) === (promise as Promise<unknown>)) {
          this.registry.pendingPromises.delete(key);
        }
      }
    })();

    return promise;
  }
}
