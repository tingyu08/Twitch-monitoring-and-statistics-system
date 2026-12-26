/**
 * redis-client 快取讀寫（AEH 拆分）：帶世代的 cache get/set，
 * 以及不帶世代的持久化狀態（raw get、follow-sync 原子合併），
 * 後者跨重啟/世代提升仍讀得回來。狀態與熔斷在 redis-client.core。
 */
import { redactCacheKeyForLog } from "./log-hash";
import { logger } from "./logger";
import {
  CACHE_PREFIX,
  cacheKey,
  getHealthyRedisClient,
  markRedisFailure,
  markRedisSuccess,
  recordRedisFailureReason,
} from "./redis-client.core";

// 回填本機時帶回 Redis 剩餘 TTL，避免本機再給滿 TTL 變 2 倍舊
export async function redisGetJsonWithTtl<T>(
  key: string
): Promise<{ value: T; ttlSeconds: number } | null> {
  const client = getHealthyRedisClient();
  if (!client) return null;
  try {
    const results = await client.pipeline().get(cacheKey(key)).pttl(cacheKey(key)).exec();
    // pipeline 單指令錯誤不 throw，檢查後才計成功
    if (results?.[0]?.[0] || results?.[1]?.[0]) {
      markRedisFailure();
      return null;
    }
    markRedisSuccess();
    const data = results?.[0]?.[1] as string | null | undefined;
    const pttl = results?.[1]?.[1] as number | undefined;
    if (!data || typeof pttl !== "number" || pttl <= 0) return null;
    return { value: JSON.parse(data) as T, ttlSeconds: Math.max(1, Math.ceil(pttl / 1000)) };
  } catch (error) {
    recordRedisFailureReason(error);
    markRedisFailure();
    logger.warn("Redis", `Redis get failed for key=${redactCacheKeyForLog(key)}`, error);
    return null;
  }
}

export async function redisSetJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  const client = getHealthyRedisClient();
  if (!client) return;

  try {
    await client.set(cacheKey(key), JSON.stringify(value), "EX", Math.max(1, ttlSeconds));
    markRedisSuccess();
  } catch (error) {
    recordRedisFailureReason(error);
    markRedisFailure();
    logger.warn("Redis", `Redis set failed for key=${redactCacheKeyForLog(key)}`, error);
  }
}

// 持久化狀態（非快取）用不帶世代的 raw key，
// 跨重啟/世代提升仍讀得回來
export async function redisGetJsonRaw<T>(key: string): Promise<T | null> {
  const client = getHealthyRedisClient();
  if (!client) return null;
  try {
    const data = await client.get(`${CACHE_PREFIX}raw:${key}`);
    markRedisSuccess();
    return data ? (JSON.parse(data) as T) : null;
  } catch (error) {
    recordRedisFailureReason(error);
    markRedisFailure();
    return null;
  }
}

// follow-sync 共用狀態原子合併（Lua）：union 待刷新 id、移除已完成 id
export async function redisMergeFollowSyncState(
  key: string,
  pendingIds: Array<string | { id: string; addedAt?: number }>,
  completedIds: Array<string | { id: string; completedAt?: number }>,
  liveStatusRefreshPending: boolean,
  liveClearedAt: number,
  ttlSeconds: number
): Promise<{
  pendingSummaryViewerIds: string[];
  pendingSummaryViewerAddedAt?: Record<string, number>;
  updatedAt: number;
} | null> {
  const client = getHealthyRedisClient();
  if (!client) return null;
  const script = `
    local raw = redis.call('GET', KEYS[1])
    local ids = {}
    local addedAt = {}
    local liveSetAt = 0
    local liveClearedAt = 0
    if raw then
      local ok, decoded = pcall(cjson.decode, raw)
      if ok and decoded then
        if type(decoded.pendingSummaryViewerIds) == 'table' then
          for _, id in ipairs(decoded.pendingSummaryViewerIds) do ids[id] = true end
        end
        if type(decoded.pendingSummaryViewerAddedAt) == 'table' then
          for id, ts in pairs(decoded.pendingSummaryViewerAddedAt) do addedAt[id] = ts end
        end
        if decoded.liveStatusRefreshPending then liveSetAt = decoded.updatedAt or 0 end
        if decoded.liveSetAt then liveSetAt = decoded.liveSetAt end
        if decoded.liveClearedAt then liveClearedAt = decoded.liveClearedAt end
      end
    end
    local t = redis.call('TIME')
    local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
    local completed = cjson.decode(ARGV[2])
    for _, entry in ipairs(completed) do
      local id = entry
      local completedAt = nil
      if type(entry) == 'table' then id = entry.id; completedAt = entry.completedAt end
      if not completedAt or not addedAt[id] or addedAt[id] <= completedAt then
        ids[id] = nil; addedAt[id] = nil
      end
    end
    local pending = cjson.decode(ARGV[1])
    for _, entry in ipairs(pending) do
      local id = entry
      local entryAddedAt = nil
      if type(entry) == 'table' then id = entry.id; entryAddedAt = entry.addedAt end
      if not ids[id] then addedAt[id] = entryAddedAt or now end
      ids[id] = true
    end
    if ARGV[3] == '1' then liveSetAt = now end
    local clearedArg = tonumber(ARGV[6]) or 0
    if clearedArg > liveClearedAt then liveClearedAt = clearedArg end
    local live = liveSetAt > liveClearedAt
    local list = {}
    for id in pairs(ids) do list[#list + 1] = id end
    -- NO：cjson 空 table 會編成 {}，手動組 JSON 保證空陣列為 []
    local encodedList = #list == 0 and '[]' or cjson.encode(list)
    local encodedAdded = next(addedAt) == nil and '{}' or cjson.encode(addedAt)
    local payload = '{"pendingSummaryViewerIds":' .. encodedList ..
      ',"pendingSummaryViewerAddedAt":' .. encodedAdded ..
      ',"liveStatusRefreshPending":' .. tostring(live) ..
      ',"liveSetAt":' .. liveSetAt ..
      ',"liveClearedAt":' .. liveClearedAt ..
      ',"updatedAt":' .. now .. '}'
    redis.call('SET', KEYS[1], payload, 'EX', tonumber(ARGV[5]))
    return payload
  `;
  try {
    const result = await client.eval(
      script,
      1,
      `${CACHE_PREFIX}raw:${key}`,
      JSON.stringify(pendingIds),
      JSON.stringify(completedIds),
      liveStatusRefreshPending ? "1" : "0",
      String(Date.now()),
      String(Math.max(1, ttlSeconds)),
      String(liveClearedAt)
    );
    markRedisSuccess();
    // Lua 回傳 JSON 以 unknown 收下逐欄窄化，形狀不符回 null
    // （呼叫端本就把 null 當合併失敗處理）。
    if (typeof result !== "string") return null;
    const parsed: unknown = JSON.parse(result);
    if (parsed === null || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    const ids = record.pendingSummaryViewerIds;
    const updatedAt = record.updatedAt;
    if (!Array.isArray(ids) || typeof updatedAt !== "number") return null;
    const addedAtRaw = record.pendingSummaryViewerAddedAt;
    // 舊 payload 無此欄位時維持缺欄位（呼叫端以 ?? {} 處理），不補空物件。
    let pendingSummaryViewerAddedAt: Record<string, number> | undefined;
    if (addedAtRaw !== null && typeof addedAtRaw === "object") {
      pendingSummaryViewerAddedAt = {};
      for (const [id, ts] of Object.entries(addedAtRaw as Record<string, unknown>)) {
        if (typeof ts === "number") pendingSummaryViewerAddedAt[id] = ts;
      }
    }
    return {
      pendingSummaryViewerIds: ids.filter((id): id is string => typeof id === "string"),
      ...(pendingSummaryViewerAddedAt ? { pendingSummaryViewerAddedAt } : {}),
      updatedAt,
    };
  } catch (error) {
    recordRedisFailureReason(error);
    markRedisFailure();
    return null;
  }
}
