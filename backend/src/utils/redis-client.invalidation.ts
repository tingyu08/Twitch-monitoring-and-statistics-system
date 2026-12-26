/**
 * redis-client 失效刪除（AEH 拆分）：單 key、批次與 prefix scan 刪除。
 * 失效語意（拿不到 client 標髒、失敗 bump 世代）在 redis-client.core。
 */
import type Redis from "ioredis";
import { redactCacheKeyForLog } from "./log-hash";
import { logger } from "./logger";
import {
  cacheKey,
  getClientForInvalidation,
  markInvalidationFailure,
  markRedisSuccess,
  recordRedisFailureReason,
  syncGenerationBeforeInvalidation,
} from "./redis-client.core";

export async function redisDeleteKey(key: string): Promise<void> {
  const client = getClientForInvalidation();
  if (!client) return;

  try {
    await syncGenerationBeforeInvalidation(client);
    await client.del(cacheKey(key));
    markRedisSuccess();
  } catch (error) {
    recordRedisFailureReason(error);
    markInvalidationFailure();
    logger.warn("Redis", `Redis del failed for key=${redactCacheKeyForLog(key)}`, error);
  }
}
export async function redisDeleteKeys(keys: string[]): Promise<number> {
  if (keys.length === 0) return 0;
  const client = getClientForInvalidation();
  if (!client) return 0;

  try {
    await syncGenerationBeforeInvalidation(client);
    const cacheKeys = keys.map((key) => cacheKey(key));
    const deleted = await client.del(...cacheKeys);
    markRedisSuccess();
    return deleted;
  } catch (error) {
    recordRedisFailureReason(error);
    markInvalidationFailure();
    logger.warn("Redis", `Redis del batch failed for ${keys.length} keys`, error);
    return 0;
  }
}

async function scanDelete(pattern: string, existingClient?: Redis): Promise<number> {
  // 沿用呼叫端已取得的 client，避免 half-open probe 被二次取用卡住
  const client = existingClient ?? getClientForInvalidation();
  if (!client) return 0;

  let cursor = "0";
  let deleted = 0;

  try {
    do {
      const [nextCursor, keys] = await client.scan(cursor, "MATCH", pattern, "COUNT", 200);
      cursor = nextCursor;
      if (keys.length > 0) {
        deleted += await client.del(...keys);
      }
    } while (cursor !== "0");
    markRedisSuccess();
  } catch (error) {
    recordRedisFailureReason(error);
    markInvalidationFailure();
    logger.warn(
      "Redis",
      `Redis scan delete failed pattern=${redactCacheKeyForLog(pattern)}`,
      error
    );
  }

  return deleted;
}

export async function redisDeleteByPrefix(prefix: string): Promise<number> {
  const client = getClientForInvalidation();
  if (client) {
    try {
      await syncGenerationBeforeInvalidation(client);
    } catch {
      markInvalidationFailure();
      return 0;
    }
  }
  return scanDelete(`${cacheKey(prefix)}*`, client ?? undefined);
}
