/**
 * redis-client 分散式鎖（AEH 拆分）：鎖 key 帶世代，
 * 解鎖用取得時回傳的完整 lockKey，不重新計算世代。
 */
import { redactCacheKeyForLog } from "./log-hash";
import { logger } from "./logger";
import {
  CACHE_PREFIX,
  currentCacheGeneration,
  getHealthyRedisClient,
  markRedisFailure,
  markRedisSuccess,
  recordRedisFailureReason,
} from "./redis-client.core";

function lockKey(key: string): string {
  return `${CACHE_PREFIX}lock:g${currentCacheGeneration()}:${key}`; // 鎖範圍與值空間世代一致
}

// 回傳實際 lockKey，世代切換後解鎖仍對同一把鎖（不重新計算世代）
export async function redisAcquireLock(
  key: string,
  token: string,
  ttlMs: number
): Promise<{ state: "acquired" | "held" | "unavailable"; lockKey: string | null }> {
  const client = getHealthyRedisClient();
  if (!client) return { state: "unavailable", lockKey: null }; // 與被持有區分，呼叫端不等待

  const fullLockKey = lockKey(key);
  try {
    const result = await client.set(fullLockKey, token, "PX", Math.max(1, ttlMs), "NX");
    markRedisSuccess();
    return result === "OK"
      ? { state: "acquired", lockKey: fullLockKey }
      : { state: "held", lockKey: null };
  } catch (error) {
    recordRedisFailureReason(error);
    markRedisFailure();
    logger.warn("Redis", `Redis lock acquire failed key=${redactCacheKeyForLog(key)}`, error);
    return { state: "unavailable", lockKey: null };
  }
}

export async function redisReleaseLock(fullLockKey: string, token: string): Promise<void> {
  const client = getHealthyRedisClient();
  if (!client) return;

  try {
    const script =
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
    await client.eval(script, 1, fullLockKey, token);
    markRedisSuccess();
  } catch (error) {
    recordRedisFailureReason(error);
    markRedisFailure();
    logger.warn(
      "Redis",
      `Redis lock release failed key=${redactCacheKeyForLog(fullLockKey)}`,
      error
    );
  }
}
