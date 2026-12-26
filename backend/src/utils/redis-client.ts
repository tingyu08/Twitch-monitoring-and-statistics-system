/**
 * Redis 快取/失效/鎖的公開入口（拆分 facade）。
 * 實作依職責拆在 redis-client.core（連線/熔斷/世代狀態擁有者）、
 * .cache、.invalidation、.tags、.lock、.bullmq；外部呼叫端一律
 * import 本檔，不得直接 import 子模組，否則會繞過既有
 * jest.mock("../redis-client")；子模組也不得 import 本檔。
 * 內部 helper（getHealthyRedisClient 等）不從本檔外洩。
 */
import {
  getRedisClient as coreGetRedisClient,
  initRedis as coreInitRedis,
} from "./redis-client.core";

export {
  getRedisCircuitBreakerStats,
  isRedisEnabled,
  isRedisReady,
  setOnCacheGenerationAdopted,
} from "./redis-client.core";
// 既有測試以 jest.spyOn 掛在這兩個匯出上；re-export 的 getter 不可
// 重設、spyOn 會失敗，改用 const 綁定（同一 reference）。
export const initRedis = coreInitRedis;
export const getRedisClient = coreGetRedisClient;
export {
  getRedisCacheParseFailureCount,
  redisGetJsonRaw,
  redisGetJsonWithTtl,
  redisMergeFollowSyncState,
  redisSetJson,
} from "./redis-client.cache";
export { redisDeleteByPrefix, redisDeleteKey, redisDeleteKeys } from "./redis-client.invalidation";
export {
  redisBumpTagVersion,
  redisGetTagVersions,
  redisSetJsonForFill,
  redisTagAddKeys,
  redisTagDelete,
  redisTagGetKeys,
} from "./redis-client.tags";
export { redisAcquireLock, redisReleaseLock } from "./redis-client.lock";
export { getBullMQConnectionOptions } from "./redis-client.bullmq";
