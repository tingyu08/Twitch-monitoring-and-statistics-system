/**
 * 快取失效（ADY 自 cache-manager 拆出）：delete/clear/deletePattern/
 * deleteRevenueCache/invalidateTag(s)。本機效果同步發生，Redis 刪除
 * fire-and-forget 且完成後再清一次本機，擋空窗回填的舊值。
 */
import { randomUUID } from "crypto";
import { readEnv } from "../config/env-schema";
import type { CacheManagerContext } from "./cache-manager.context";
import type { CacheFillRegistry } from "./cache-manager.fill-registry";
import { redactCacheKeyForLog } from "./log-hash";
import { logger } from "./logger";
import {
  redisBumpTagVersion,
  redisDeleteByPrefix,
  redisDeleteKey,
  redisDeleteKeys,
  redisTagDelete,
  redisTagGetKeys,
} from "./redis-client";

const CACHE_CLEAR_REDIS_NAMESPACE = readEnv("CACHE_CLEAR_REDIS_NAMESPACE");

export class CacheInvalidator {
  constructor(
    private readonly ctx: CacheManagerContext,
    private readonly registry: CacheFillRegistry
  ) {}

  /**
   * 刪除快取項目
   */
  delete(key: string): void {
    this.ctx.deleteLocalOnly(key);

    if (this.ctx.redisEnabled) {
      // Redis DEL 前要先同步世代（一次往返），空窗內新 fill
      // 可能讀到舊值回填 L1 且之後沒人清；DEL 完成後再清一次本機。
      // 誤清空窗後的新鮮值只是多一次 miss，不影響正確性。
      void redisDeleteKey(key)
        .then(() => this.ctx.deleteLocalOnly(key))
        .catch((err) =>
          logger.warn("Cache", `Redis deleteKey failed for key ${redactCacheKeyForLog(key)}`, err)
        );
    }
  }

  /**
   * 清除所有快取
   */
  clear(): void {
    const keysSnapshot = this.ctx.clearLocal();

    if (this.ctx.redisEnabled) {
      if (keysSnapshot.length > 0) {
        // 同 delete，DEL 完成後再清一次，擋空窗回填的舊值
        void redisDeleteKeys(keysSnapshot)
          .then(() => {
            for (const key of keysSnapshot) {
              this.ctx.deleteLocalOnly(key);
            }
          })
          .catch((err) =>
            logger.warn("Cache", `Redis clear (deleteKeys ${keysSnapshot.length}) failed`, err)
          );
      }

      if (CACHE_CLEAR_REDIS_NAMESPACE) {
        void redisDeleteByPrefix("")
          .then(() => this.ctx.clearLocal())
          .catch((err) =>
            logger.warn("Cache", "Redis clear namespace (deleteByPrefix) failed", err)
          );
      }
    }
  }

  /**
   * 依據前綴模式刪除多個快取項目
   * @param pattern 前綴模式（例如 "revenue:streamerId:"）
   * @returns 刪除的項目數量
   */
  deletePattern(pattern: string): number {
    return this.deletePatternTracked(pattern).count;
  }

  // 可 await 版本，prewarm 等 prefix 刪除完成才暖（SCAN 晚完成
  // 會刪掉剛暖好的值）
  deletePatternTracked(pattern: string, localOnly = false): { count: number; done: Promise<void> } {
    this.registry.invalidateFillsMatching((key) => key.startsWith(pattern));
    const indexedKeys = this.ctx.prefixIndex.get(pattern);
    const candidateKeys = indexedKeys ? Array.from(indexedKeys) : Array.from(this.ctx.cache.keys());

    let count = 0;
    for (const key of candidateKeys) {
      if (key.startsWith(pattern)) {
        this.ctx.deleteLocalOnly(key);
        count++;
      }
    }

    let done: Promise<void> = Promise.resolve();
    if (this.ctx.redisEnabled && !localOnly) {
      // 同 delete，DEL 完成後再掃一次本機，擋空窗回填的舊值
      done = redisDeleteByPrefix(pattern)
        .then((): void => {
          for (const key of Array.from(this.ctx.cache.keys())) {
            if (key.startsWith(pattern)) {
              this.ctx.deleteLocalOnly(key);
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
  // 回傳 Promise，prewarm 呼叫端等失效完成再暖快取（否則 fill 被
  // 進行中失效預標、永遠寫不進去）
  deleteRevenueCache(streamerId: string): Promise<void> {
    // revenue key 全帶 streamer tag，Redis 由 invalidateTag 清，
    // 不再全 keyspace prefix SCAN；本機仍清 prefix
    const { count: deleted, done: prefixDone } = this.deletePatternTracked(
      `revenue:${streamerId}:`,
      true
    );
    // invalidateTag 失敗不可讓 Promise.all 提早 resolve，prefix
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

  async invalidateTag(tag: string): Promise<number> {
    // 同步登記進行中失效，期間新開始的 fill 不寫快取（見 registerFill）
    this.registry.activeInvalidations.set(
      tag,
      (this.registry.activeInvalidations.get(tag) ?? 0) + 1
    );
    try {
      return await this.invalidateTagInner(tag);
    } finally {
      // 失效期間開始、快照外 key 的 fill pending 一併清掉，
      // 失效完成後的新請求重跑 factory 不合併舊 fill。
      this.registry.invalidateFillsMatching((_key, token) => token.tags.includes(tag));
      const remaining = (this.registry.activeInvalidations.get(tag) ?? 1) - 1;
      if (remaining <= 0) {
        this.registry.activeInvalidations.delete(tag);
      } else {
        this.registry.activeInvalidations.set(tag, remaining);
      }
    }
  }

  private async invalidateTagInner(tag: string): Promise<number> {
    // key 尚未進 tagIndex 時也要先讓帶此 tag 的 in-flight fill 失效，
    // 不能等 redisTagGetKeys 回來才處理。
    this.registry.invalidateFillsMatching((_key, token) => token.tags.includes(tag));

    // 先 INCR tag version，讓他實例 in-flight fill 的
    // 寫回被 Lua 擋下；刪完後再 INCR 一次，擋 INCR→DEL 空窗內讀到
    // 舊值又回填 L1 的 fill（其 version 比對會看到第二次 INCR）。
    // 每次失效一筆唯一標記，漏 end 自行到期不續命
    const markerId = randomUUID();
    if (this.ctx.redisEnabled) {
      await redisBumpTagVersion(tag, "begin", markerId);
    }

    const localKeys = Array.from(this.ctx.tagIndex.get(tag) || []);
    let remoteKeys: string[] = [];

    if (this.ctx.redisEnabled) {
      remoteKeys = await redisTagGetKeys(tag);
    }

    const keys = Array.from(new Set([...localKeys, ...remoteKeys]));
    for (const key of keys) {
      this.ctx.deleteLocalOnly(key);
    }
    if (this.ctx.redisEnabled && keys.length > 0) {
      await redisDeleteKeys(keys);
    }

    // 不整組刪 tagIndex/ZSET，等待期間新寫入的 key
    // 會脫離索引；快照內的 key 已由 delete→removeLocal 逐一移除
    if (this.ctx.redisEnabled) {
      await redisTagDelete(tag, keys);
    }

    // DEL 前的世代同步空窗內，新 fill 可能讀到 Redis 舊值
    // 回填 L1；失效完成後再清一次快照 key，否則已刪除資料（如清除訊息/
    // 刪帳後的統計）會在本機活到 TTL 到期。誤清新鮮值只是多一次 miss。
    for (const key of keys) {
      this.ctx.deleteLocalOnly(key);
    }

    if (this.ctx.redisEnabled) {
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
}
