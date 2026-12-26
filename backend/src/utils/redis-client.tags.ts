/**
 * redis-client tag 索引與 version（AEH 拆分）：ZSET tag 索引、
 * per-tag version、失效標記與 fill 原子條件寫入。
 * 世代與熔斷狀態在 redis-client.core；tag 常數由本檔自持。
 */
import { redactCacheKeyForLog } from "./log-hash";
import { logger } from "./logger";
import {
  CACHE_PREFIX,
  cacheKey,
  currentCacheGeneration,
  getClientForInvalidation,
  getHealthyRedisClient,
  markInvalidationFailure,
  markRedisFailure,
  markRedisSuccess,
  recordRedisFailureReason,
  syncGenerationBeforeInvalidation,
} from "./redis-client.core";

// 舊版 tag 索引（SET、無 TTL）。改用 TAG_ZSET_PREFIX；舊 key 只讀/刪，
// 並在同一 tag 下次寫入時補上 TTL，讓既有永久 SET 自然消失。
const TAG_PREFIX = "bmad:cache-tag:";
const TAG_ZSET_PREFIX = "bmad:cache-tagz:";
// per-tag version。invalidateTag 前後各 INCR 一次，
// fill 開始時讀 version、寫回時 Lua 原子比對，擋他實例 in-flight fill
// 把失效前舊值寫回 Redis 擴散到所有實例（本機 fill token 只管本機）。
const TAG_VER_PREFIX = "bmad:cache-tag-ver:";
const TAG_VER_TTL_SECONDS = 7 * 24 * 60 * 60;
// 跨實例「失效進行中」標記（ZSET）。OO 的 activeInvalidations 只管本機；
// 他實例在 INCR1→INCR2 空窗開始的巢狀 fill 讀到新 version、內層命中
// 未刪舊值，外層 Lua 比對通過把舊值寫回 Redis L2 擴散全叢集。
const TAG_INVAL_PREFIX = "bmad:cache-tag-inval:";
const TAG_INVAL_TTL_SECONDS = 30;
// 舊 SET 補的 TTL：舊實例寫入的 key TTL 不會超過這個（保守取 24h），過了就沒有
// 需要靠它失效的 key。
const LEGACY_TAG_SET_TTL_SECONDS = 24 * 60 * 60;

function tagKey(tag: string): string {
  return `${TAG_ZSET_PREFIX}g${currentCacheGeneration()}:${tag}`;
}

function legacyTagKey(tag: string): string {
  return `${TAG_PREFIX}${tag}`;
}

/**
 * tag 索引改成 ZSET（member = cache key，score = 該 key 的到期時間 ms）。
 * 舊版 SET 沒有 TTL，活躍 tag 的成員只增不減（key 早已過期仍留在 SET 裡）。
 * 單純 sadd 後 expire 會在每次寫入重置 TTL，活躍 tag 永不過期、成員照樣累積；
 * 只在新建時 expire 則 tag 可能早於成員過期，失效時漏刪。所以：
 * - 每次寫入順手 ZREMRANGEBYSCORE 清掉已過期成員 → 大小上限 = 仍存活的 key 數
 * - tag key 的 TTL 只往後延到「最晚到期成員」（PTTL < ttl 才 PEXPIRE），不會早於成員過期；
 *   沒有新寫入時整個 tag 隨最後一個成員一起過期
 * 用 Lua 一次完成，避免多實例並發時 PEXPIRE 互相覆蓋成較短值；時間取 Redis TIME，
 * 不受各實例時鐘偏差影響（需 Redis >= 5 的 effects replication，BullMQ 本來就要求）。
 */
const TAG_ADD_SCRIPT = `
local ttl = tonumber(ARGV[1])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
for i = 3, #ARGV do
  redis.call('ZADD', KEYS[1], now + ttl, ARGV[i])
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('PTTL', KEYS[1]) < ttl then
  redis.call('PEXPIRE', KEYS[1], ttl)
end
if redis.call('TTL', KEYS[2]) == -1 then
  redis.call('EXPIRE', KEYS[2], tonumber(ARGV[2]))
end
return 1
`;

export async function redisTagAddKeys(
  tag: string,
  keys: string[],
  ttlSeconds: number
): Promise<void> {
  // tag 寫入被略過/失敗時 value 已在 Redis 但不在
  // tag 索引，失效刪不到。比照失效命令：跳過或失敗都 bump 世代。
  if (keys.length === 0) return;
  const client = getClientForInvalidation();
  if (!client) return;

  // 與 redisSetJson 相同的下限，tag 成員到期時間 >= 對應 cache key 的到期時間
  const ttlMs = (Number.isFinite(ttlSeconds) ? Math.max(1, Math.ceil(ttlSeconds)) : 1) * 1000;

  try {
    await client.eval(
      TAG_ADD_SCRIPT,
      2,
      tagKey(tag),
      legacyTagKey(tag),
      ttlMs,
      LEGACY_TAG_SET_TTL_SECONDS,
      ...keys.map((key) => cacheKey(key))
    );
    markRedisSuccess();
  } catch (error) {
    recordRedisFailureReason(error);
    markInvalidationFailure();
    logger.warn("Redis", `Redis tag add failed for tag=${redactCacheKeyForLog(tag)}`, error);
  }
}

export async function redisTagGetKeys(tag: string): Promise<string[]> {
  const client = getClientForInvalidation();
  if (!client) return [];

  try {
    await syncGenerationBeforeInvalidation(client);
    // 已過期成員可能還沒被下次寫入清掉，一併回傳無妨（刪不存在的 key 是 no-op）。
    // 舊版 SET 也讀，滾動部署期間舊實例寫入的 key 仍能被失效。
    const [values, legacyValues] = await Promise.all([
      client.zrange(tagKey(tag), 0, -1),
      client.smembers(legacyTagKey(tag)),
    ]);
    markRedisSuccess();
    return Array.from(new Set([...values, ...legacyValues])).map((value) =>
      value.replace(new RegExp(`^${CACHE_PREFIX}(g\\d+:)?`), "")
    );
  } catch (error) {
    recordRedisFailureReason(error);
    markInvalidationFailure();
    logger.warn("Redis", `Redis tag members failed for tag=${redactCacheKeyForLog(tag)}`, error);
    return [];
  }
}

export async function redisTagDelete(tag: string, members?: string[]): Promise<void> {
  const client = getClientForInvalidation();
  if (!client) return;

  try {
    await syncGenerationBeforeInvalidation(client);
    // 只移除讀到的成員，不 DEL 整個 ZSET，
    // 否則等待 ZRANGE 期間新寫入的 key 會脫離 tag 索引、之後漏刪
    if (members && members.length > 0) {
      const fullKeys = members.map((key) => cacheKey(key));
      await client.zrem(tagKey(tag), ...fullKeys);
      await client.srem(legacyTagKey(tag), ...fullKeys);
    } else if (!members) {
      await client.del(tagKey(tag), legacyTagKey(tag));
    }
    markRedisSuccess();
  } catch (error) {
    recordRedisFailureReason(error);
    markInvalidationFailure();
    logger.warn("Redis", `Redis tag delete failed for tag=${redactCacheKeyForLog(tag)}`, error);
  }
}

function tagVersionKey(tag: string): string {
  return `${TAG_VER_PREFIX}${tag}`;
}

function tagInvalidationKey(tag: string): string {
  return `${TAG_INVAL_PREFIX}${tag}`;
}

/**
 * 讀各 tag 目前 version（缺 key = 0）。
 * QM 三態：number[] 正常；null = 失效進行中/pipeline 錯誤（fail-closed
 * 什麼都不寫）；"unavailable" = 熔斷/未連線拿不到 client（讀不到 Redis
 * 就不會讀到失效中舊值，呼叫端可短 TTL 寫 L1 避免 DB 被打爆）。
 */
export async function redisGetTagVersions(
  tags: string[]
): Promise<number[] | null | "unavailable"> {
  if (tags.length === 0) return null;
  const client = getHealthyRedisClient();
  if (!client) return "unavailable";
  try {
    const pipeline = client.pipeline();
    for (const tag of tags) pipeline.get(tagVersionKey(tag));
    // 任一 tag 有未過期失效標記就回 null，fill/回填 fail-closed
    // 標記 score 用 Redis TIME，這裡用 app 時鐘比對；留 5 秒容差
    // 吸收時鐘偏移（多擋 5 秒只是多一次 miss）
    const nowMs = Date.now() - 5000;
    for (const tag of tags) pipeline.zcount(tagInvalidationKey(tag), nowMs, "+inf");
    const results = await pipeline.exec();
    // ioredis pipeline 單指令失敗不 throw，錯誤在
    // results[i][0]。不檢查會把失敗當 version 0 回傳（fail-open），
    // 舊值可能通過比對寫回 L1。任一錯誤整筆回 null 並記失敗。
    const firstError = results?.find((entry) => entry?.[0])?.[0];
    if (firstError) {
      recordRedisFailureReason(firstError);
      markRedisFailure();
      return null;
    }
    const invalidating = tags.some((_, i) => {
      const raw = results?.[tags.length + i]?.[1] as number | string | null | undefined;
      return raw ? Number(raw) > 0 : false;
    });
    markRedisSuccess();
    if (invalidating) return null;
    return tags.map((_, i) => {
      const raw = results?.[i]?.[1] as string | null | undefined;
      const parsed = raw ? Number(raw) : 0;
      return Number.isFinite(parsed) ? parsed : 0;
    });
  } catch (error) {
    recordRedisFailureReason(error);
    markRedisFailure();
    return null;
  }
}

/**
 * INCR tag version 並刷新 TTL（Lua 原子，避免 INCR 後掛掉留無 TTL key）。
 * phase=begin 在 ZSET 放一筆 30 秒到期的失效標記（markerId 唯一），
 * phase=end ZREM 同一筆；漏 end 的標記自行到期、不被後續 begin 續命
 * （共用計數漏減會被熱門 tag 頻繁失效永久續命）。無 phase 單純 bump。
 */
export async function redisBumpTagVersion(
  tag: string,
  phase?: "begin" | "end",
  markerId?: string
): Promise<void> {
  const client = getClientForInvalidation();
  if (!client) return;
  try {
    const nowLua =
      "local t = redis.call('TIME') local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000) ";
    const script =
      phase === "begin"
        ? `local v = redis.call('INCR', KEYS[1]) redis.call('EXPIRE', KEYS[1], ARGV[1]) ${nowLua}redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now) redis.call('ZADD', KEYS[2], now + tonumber(ARGV[2]) * 1000, ARGV[3]) redis.call('EXPIRE', KEYS[2], tonumber(ARGV[2]) * 2) return v`
        : phase === "end"
          ? `local v = redis.call('INCR', KEYS[1]) redis.call('EXPIRE', KEYS[1], ARGV[1]) ${nowLua}redis.call('ZREM', KEYS[2], ARGV[3]) redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now) return v`
          : "local v = redis.call('INCR', KEYS[1]) redis.call('EXPIRE', KEYS[1], ARGV[1]) return v";
    await client.eval(
      script,
      2,
      tagVersionKey(tag),
      tagInvalidationKey(tag),
      TAG_VER_TTL_SECONDS,
      TAG_INVAL_TTL_SECONDS,
      markerId ?? ""
    );
    markRedisSuccess();
  } catch (error) {
    recordRedisFailureReason(error);
    // version 沒推進 = 失效可能被舊 fill 蓋回，比照失效失敗 bump 世代涵蓋
    markInvalidationFailure();
    logger.warn(
      "Redis",
      `Redis tag version bump failed for tag=${redactCacheKeyForLog(tag)}`,
      error
    );
  }
}

/**
 * fill 寫回 Redis 的原子條件寫入。任一 tag version 與 fill 開始時
 * 不同（期間有人失效）就整筆不寫（回 false）；全等才 SET value 並
 * ZADD 各 tag 索引（邏輯同 TAG_ADD_SCRIPT）。
 * KEYS: [cacheKey, ...tagZKeys, ...legacyTagKeys, ...tagVersionKeys, ...tagInvalidationKeys]
 * ARGV: [ttlMs, legacyTtlSeconds, json, ttlSeconds, tagCount, ...expectedVersions]
 */
export async function redisSetJsonForFill(
  key: string,
  value: unknown,
  ttlSeconds: number,
  tags: string[],
  expectedVersions: number[]
): Promise<"written" | "conflict" | "error"> {
  // fill 寫回失敗不走 invalidation 語意。Lua 原子，
  // 失敗整筆不寫、不留舊值；若比照失效失敗 bump 世代，寫入逾時/MISCONF
  // 會讓全叢集切世代清 L1、新 key 全 miss、更多 fill 再失敗自我放大。
  const client = getHealthyRedisClient();
  if (!client) return "error";
  const ttl = Math.max(1, Math.ceil(ttlSeconds));
  const script = `
local n = tonumber(ARGV[5])
for i = 1, n do
  local cur = tonumber(redis.call('GET', KEYS[1 + 2 * n + i]) or '0')
  if cur ~= tonumber(ARGV[5 + i]) then return 0 end
  -- PF/PH：任一 tag 有未過期失效標記不寫回
  local t0 = redis.call('TIME')
  local now0 = tonumber(t0[1]) * 1000 + math.floor(tonumber(t0[2]) / 1000)
  if redis.call('ZCOUNT', KEYS[1 + 3 * n + i], now0, '+inf') > 0 then return 0 end
end
redis.call('SET', KEYS[1], ARGV[3], 'EX', tonumber(ARGV[4]))
local ttlMs = tonumber(ARGV[1])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
for i = 1, n do
  local tagKey = KEYS[1 + i]
  redis.call('ZADD', tagKey, now + ttlMs, KEYS[1])
  redis.call('ZREMRANGEBYSCORE', tagKey, '-inf', now)
  if redis.call('PTTL', tagKey) < ttlMs then
    redis.call('PEXPIRE', tagKey, ttlMs)
  end
  if redis.call('TTL', KEYS[1 + n + i]) == -1 then
    redis.call('EXPIRE', KEYS[1 + n + i], tonumber(ARGV[2]))
  end
end
return 1
`;
  try {
    const result = await client.eval(
      script,
      1 + tags.length * 4,
      cacheKey(key),
      ...tags.map((tag) => tagKey(tag)),
      ...tags.map((tag) => legacyTagKey(tag)),
      ...tags.map((tag) => tagVersionKey(tag)),
      ...tags.map((tag) => tagInvalidationKey(tag)),
      ttl * 1000,
      LEGACY_TAG_SET_TTL_SECONDS,
      JSON.stringify(value),
      ttl,
      tags.length,
      ...expectedVersions
    );
    markRedisSuccess();
    return result === 1 ? "written" : "conflict";
  } catch (error) {
    recordRedisFailureReason(error);
    markRedisFailure();
    logger.warn("Redis", `Redis fill set failed for key=${redactCacheKeyForLog(key)}`, error);
    return "error";
  }
}
