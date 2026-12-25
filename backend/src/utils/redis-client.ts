import Redis, { type RedisOptions } from "ioredis";
import { redactCacheKeyForLog } from "./log-hash";
import { logger } from "./logger";
import { createThrottledWarn } from "./throttled-warn";
import { readEnv } from "../config/env-schema";

// G1：WARN log 的 key/tag/pattern 一律經 redactCacheKeyForLog，不寫出 viewerId 等 id

const CACHE_PREFIX = "bmad:cache:";
// 舊版 tag 索引（SET、無 TTL）。改用 TAG_ZSET_PREFIX；舊 key 只讀/刪，
// 並在同一 tag 下次寫入時補上 TTL，讓既有永久 SET 自然消失。
const TAG_PREFIX = "bmad:cache-tag:";
const TAG_ZSET_PREFIX = "bmad:cache-tagz:";
// per-tag version。invalidateTag 前後各 INCR 一次，
// fill 開始時讀 version、寫回時 Lua 原子比對，擋他實例 in-flight fill
// 把失效前舊值寫回 Redis 擴散到所有實例（本機 fill token 只管本機）。
const TAG_VER_PREFIX = "bmad:cache-tag-ver:";
const TAG_VER_TTL_SECONDS = 7 * 24 * 60 * 60;
// 跨實例「失效進行中」計數。OO 的 activeInvalidations 只管本機；
// 他實例在 INCR1→INCR2 空窗開始的巢狀 fill 讀到新 version、內層命中
// 未刪舊值，外層 Lua 比對通過把舊值寫回 Redis L2 擴散全叢集。
const TAG_INVAL_PREFIX = "bmad:cache-tag-inval:";
const TAG_INVAL_TTL_SECONDS = 30;
// 舊 SET 補的 TTL：舊實例寫入的 key TTL 不會超過這個（保守取 24h），過了就沒有
// 需要靠它失效的 key。
const LEGACY_TAG_SET_TTL_SECONDS = 24 * 60 * 60;

let redisClient: Redis | null = null;
let redisFailureCount = 0;
let redisDisabledUntil = 0;
let redisCircuitOpenedCount = 0;
let redisLastFailureReason: string | null = null;
let redisCircuitState: "closed" | "open" | "half-open" = "closed";
let redisHalfOpenProbeInFlight = false;
// 同一 probe 期間 invalidation-skipped 只 bump 一次
let bumpedForCurrentProbe = false;
// 快取世代。斷線或熔斷開啟期間的失效操作會被丟棄，
// Redis 恢復後舊值又被讀回。世代進 key 前綴： bump 後舊世代的值與
// tag 索引永遠讀不到（留待 TTL 過期），失效不遺失。
let cacheGeneration = 0;
let pendingGenerationAdopt = false;
// 本程序遺失過失效操作才算髒；乾淨啟動/重連只 GET 採用不 INCR，避免全叢集清快取
let generationDirty = false;
// 每程序第一次 adopt 仍 INCR（崩潰前遺失的失效無法由新程序得知）；同程序重連才 GET
let generationAdoptedOnce = false;
// 世代 adopt 成功前不開放 Redis 讀寫，避免啟動窗口
// 落在固定 g0、讀到前一個 process 的舊值
let generationAdopted = false;
let lastAdoptAttemptAt = 0;
// 多實例世代同步。其他實例 bump 後本機定期 GET 共用世代採用較大值
let lastGenerationRefreshAt = 0;
let onGenerationAdopted: (() => void) | null = null;
export function setOnCacheGenerationAdopted(handler: (() => void) | null): void {
  onGenerationAdopted = handler;
}
function refreshGenerationThrottled(client: Redis): void {
  const now = Date.now();
  if (now - lastGenerationRefreshAt < 10_000) return;
  lastGenerationRefreshAt = now;
  void client
    .get("bmad:cache-gen")
    .then((raw) => {
      const gen = raw ? Number(raw) : NaN;
      if (Number.isFinite(gen) && gen > cacheGeneration) {
        cacheGeneration = gen;
        logger.warn("Redis", "Adopted newer cache generation from another instance");
        onGenerationAdopted?.();
      }
    })
    .catch((): undefined => undefined);
}
function bumpCacheGeneration(reason: string): void {
  generationDirty = true;
  cacheGeneration += 1;
  logger.warn("Redis", `Cache generation bumped (${reason}), stale Redis values abandoned`);
  // 世代同步寫回 Redis，重啟後 INCR 取得更大值，
  // 不會回到 g0 讀到舊值（fire-and-forget，失敗由下次 ready 的 INCR 保證遞增）
  const client = getRedisClient();
  if (client) {
    void Promise.resolve()
      .then(() => client.incr("bmad:cache-gen"))
      .then((gen) => {
        if (gen > cacheGeneration) {
          cacheGeneration = gen;
          // 採用更大世代也要清 L1/作廢進行中 fill
          onGenerationAdopted?.();
        }
        generationDirty = false;
      })
      .catch((): undefined => {
        pendingGenerationAdopt = true;
        return undefined;
      });
  } else {
    pendingGenerationAdopt = true;
  }
}

// 非斷線類失效錯誤（MISCONF/READONLY）讀取仍成功、
// 熔斷永遠開不了，失效會靜默遺失。失效命令失敗直接 bump 世代
/**
 * half-open 期間失效命令拿不到 client 被靜默丟棄，
 * 舊值留在目前世代。拿不到 client 且 Redis 曾就緒時 bump 世代，
 * 讓被跳過的失效以世代切換涵蓋。
 */
function getClientForInvalidation(): Redis | null {
  const client = getHealthyRedisClient();
  // 熔斷/未就緒期間被丟掉的失效要標髒，恢復 adopt 時強制 INCR 涵蓋
  if (!client && redisReady) generationDirty = true;
  // 只在 half-open probe 飛行中 bump。circuit open 時開啟當下已
  // bump 過、寫入也拿不到 client，重複 bump 只會洗 log 與繞過熔斷送 INCR
  if (
    !client &&
    redisReady &&
    redisCircuitState === "half-open" &&
    redisHalfOpenProbeInFlight &&
    !bumpedForCurrentProbe
  ) {
    bumpedForCurrentProbe = true;
    bumpCacheGeneration("invalidation-skipped");
  }
  return client;
}

function markInvalidationFailure(): void {
  markRedisFailure();
  bumpCacheGeneration("invalidation-failed");
}

// 每次連上 Redis 都 INCR 共用世代並採用，
// 程序重啟/部署/回滾後不會重用舊世代的 key 空間
async function adoptRedisGeneration(client: Redis, force = false): Promise<void> {
  // adopt 重試節流。MISCONF/READONLY 下 GET 成功、INCR
  // 失敗時，pending 旗標會讓每次讀取都 adopt→bump→pending 形成迴圈
  const now = Date.now();
  if (!force && now - lastAdoptAttemptAt < REDIS_CIRCUIT_BREAKER_MS) {
    pendingGenerationAdopt = true;
    return;
  }
  lastAdoptAttemptAt = now;
  const prevGeneration = cacheGeneration;
  try {
    if (generationAdoptedOnce && !generationDirty && !pendingGenerationAdopt) {
      const raw = await client.get("bmad:cache-gen").catch((): undefined => undefined);
      const shared = raw ? Number(raw) : NaN;
      if (Number.isFinite(shared) && shared >= cacheGeneration) {
        cacheGeneration = shared;
        if (shared > prevGeneration) onGenerationAdopted?.();
        generationAdopted = true;
        lastGenerationRefreshAt = Date.now();
        return;
      }
      if (raw === null && cacheGeneration === 0) {
        // 尚無共用世代：初始化為 0 即可，不需 INCR
        generationAdopted = true;
        lastGenerationRefreshAt = Date.now();
        return;
      }
    }
    let gen = await client.incr("bmad:cache-gen");
    // 熔斷期間本機 bump 但 INCR 失敗時，Redis 值可能低於
    // 本機世代；補推到嚴格大於本機，避免重啟後重用已作廢世代
    if (gen <= cacheGeneration) {
      gen = await client.incrby("bmad:cache-gen", cacheGeneration - gen + 1);
    }
    cacheGeneration = gen;
    if (gen > prevGeneration) onGenerationAdopted?.();
    pendingGenerationAdopt = false;
    generationDirty = false;
    generationAdopted = true;
    generationAdoptedOnce = true;
    lastGenerationRefreshAt = Date.now();
  } catch {
    // 本機世代已因失效失敗 bump 過（髒世代），adopt 失敗不再 bump，
    // 只保留 pending 等節流後重試
    pendingGenerationAdopt = true;
  }
}

const REDIS_FAILURE_THRESHOLD = readEnv("REDIS_FAILURE_THRESHOLD");
const REDIS_CIRCUIT_BREAKER_MS = readEnv("REDIS_CIRCUIT_BREAKER_MS");

function getRedisUrl(): string | null {
  // 支援多種環境變數名稱（REDIS_URI / REDIS_CONNECTION_STRING 亦可）
  const url = (
    readEnv("REDIS_URL") ||
    readEnv("REDIS_URI") ||
    readEnv("REDIS_CONNECTION_STRING")
  )?.trim();
  return url && url.length > 0 ? url : null;
}

let redisReady = false;
let redisInitPromise: Promise<void> | null = null;

export function isRedisEnabled(): boolean {
  return Boolean(getRedisUrl());
}

export function isRedisReady(): boolean {
  return redisReady;
}

export function getRedisClient(): Redis | null {
  if (!redisReady || !redisClient) {
    return null;
  }
  return redisClient;
}

// ZE：首次連線總時限。connectTimeout（預設 10 秒）與
// commandTimeout 2 秒大致有界，例外是 Redis 卡在 LOADING：
// ready check 重試間隔有 cap、總時限沒有，connect() 永不返回
// 會擋住 server 後續 jobs／Twitch／EventSub 排程且 health
// 看不到。30 秒高於一般失敗路徑（約 16–18 秒）不誤切；逾時
// 降級續行比照既有連不上 fallback（Redis 是快取，不 fail-fast
// 改產品行為），背景續連、ready 事件翻旗標並 adopt 世代。
// 取捨（與 Claude 辯論定案）：LOADING 超過 30 秒才 ready 時
// websocket gateway 已放棄 Redis adapter 不補啟用——與既有
// 快速失敗相同，且避免 socket.io 中途換 adapter 讓既有 socket
// 留在舊 adapter 收不到房間廣播（單實例部署下是好處）；世代
// 語意：proceed-before-ready 期間失效丟棄，首次 adopt 必 INCR
// 世代＋清 L1 涵蓋，HTTP 本來就已在 listen 後服務。
const REDIS_INIT_TIMEOUT_MS = 30_000;

/**
 * 初始化 Redis 連線（嘗試連線，失敗時 graceful fallback）
 * 呼叫多次是安全的，只會初始化一次
 */
export async function initRedis(): Promise<boolean> {
  if (redisReady) return true;
  if (redisInitPromise) {
    await redisInitPromise;
    return redisReady;
  }

  const redisUrl = getRedisUrl();
  if (!redisUrl) return false;

  // ZE：總時限逾時後 gaveUp——原流程晚到不再動 redisReady：
  // ready handler 已翻旗標並 adopt（重複 INCR 會多清一次 L1），
  // 且 ready→close 後 connect 晚到 resolve 不可把已斷線狀態
  // 蓋回 true。不可刪掉流程內的 redisReady = true：connect
  // resolve 與 ready 事件順序不保證，且既有測試 mock 只
  // resolve connect 不發 ready。
  let gaveUp = false;
  let initClient: Redis | null = null;
  const flow = (async () => {
    try {
      const client = new Redis(redisUrl, {
        maxRetriesPerRequest: 1,
        // Redis 半死（TCP 停住）時命令要有逾時，
        // 否則快取讀取路徑永久卡住、熔斷也永遠不開
        commandTimeout: 2000,
        enableReadyCheck: true,
        lazyConnect: true, // 不自動連線，等手動 connect
        // 以前 retryStrategy 回 null，斷線後永遠不重連，
        // redisReady 還一直是 true。改成有上限的退避（ioredis 預設值），
        // 斷線後背景持續重試。
        retryStrategy: (times: number) => Math.min(times * 50, 2000),
      });

      // 連線狀態只在狀態轉換時寫 log。以前 error handler
      // 每次重試都 warn 一次，Redis 掛掉期間每約 2 秒洗一條 log。
      // O3：只記 debug 時 production 看不到斷線原因；改成節流 warn
      // （每 60 秒最多一筆並附抑制次數），兼顧可觀測性與不洗版。
      const warnClientError = createThrottledWarn("Redis", "Redis client error");
      client.on("error", (error: unknown) => {
        warnClientError(error);
      });

      client.on("ready", () => {
        if (!redisReady) {
          logger.info("Redis", "Redis 已連線");
        }
        redisReady = true;
        void adoptRedisGeneration(client, true);
      });

      client.on("close", () => {
        if (redisReady) {
          logger.warn("Redis", "Redis 連線已中斷，將自動重連");
          bumpCacheGeneration("disconnect");
        }
        redisReady = false;
      });

      client.on("end", () => {
        if (redisReady) {
          logger.warn("Redis", "Redis 連線已結束");
          bumpCacheGeneration("disconnect");
        }
        redisReady = false;
      });

      // 先把 client 存起來再 connect。connect 在 Redis
      // 一開始就掛掉時會 reject，但 client 會在背景持續重連、ready 事件
      // 到時把 redisReady 翻回 true；以前 catch 把 client 設回 null，
      // 等於把這個正在重連的 client 漏掉，之後再 init 也只會建第二個。
      redisClient = client;
      initClient = client;
      await client.connect();
      if (gaveUp) return;
      redisReady = true;
      await adoptRedisGeneration(client, true);
      logger.info("Redis", "Redis connected");
    } catch (error) {
      if (gaveUp) return;
      // 不把 redisClient 設回 null：client 仍在背景按 retryStrategy 重連，
      // ready 事件到時會自動恢復。只把旗標留在 false。
      redisReady = false;
      logger.warn("Redis", "Redis 無法連線，將在背景持續重試（連上後自動恢復）", error);
    }
  })();

  // ZE：redisInitPromise 必須在總時限逾時時 settle，後續呼叫者
  // 不可再 await 卡死的 connect；回 redisReady 現值而非寫死
  // false——逾時當下可能已 ready、只剩 adopt 未完。
  let timeoutHandle: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timeoutHandle = setTimeout(() => resolve("timeout"), REDIS_INIT_TIMEOUT_MS);
    timeoutHandle.unref?.();
  });
  redisInitPromise = Promise.race([flow.then(() => "done" as const), timeoutPromise])
    .then((result) => {
      if (result === "timeout") {
        gaveUp = true;
        logger.warn(
          "Redis",
          `Redis 首次連線超過 ${REDIS_INIT_TIMEOUT_MS / 1000} 秒未就緒` +
            `（status=${initClient?.status ?? "unknown"}，可能卡在 LOADING），` +
            "先降級啟動，背景續連成功後自動恢復"
        );
      }
    })
    .finally(() => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    });

  await redisInitPromise;
  return redisReady;
}

function isRedisCircuitOpen(): boolean {
  return redisCircuitState === "open" && redisDisabledUntil > Date.now();
}

function markRedisSuccess(): void {
  const recovered = redisCircuitState !== "closed";
  redisFailureCount = 0;
  redisDisabledUntil = 0;
  redisCircuitState = "closed";
  redisHalfOpenProbeInFlight = false;
  bumpedForCurrentProbe = false;
  // 熔斷恢復（無斷線、不觸發 ready）也要同步世代
  if (recovered || pendingGenerationAdopt) {
    pendingGenerationAdopt = false;
    const client = getRedisClient();
    if (client) void adoptRedisGeneration(client);
  }
}

function markRedisFailure(): void {
  if (redisCircuitState === "half-open") {
    redisDisabledUntil = Date.now() + REDIS_CIRCUIT_BREAKER_MS;
    redisCircuitOpenedCount += 1;
    redisCircuitState = "open";
    redisHalfOpenProbeInFlight = false;
    bumpedForCurrentProbe = false;
    redisFailureCount = 0;
    bumpCacheGeneration("circuit-open");
    logger.warn(
      "Redis",
      `Half-open probe failed, reopen circuit for ${REDIS_CIRCUIT_BREAKER_MS}ms`
    );
    return;
  }

  redisFailureCount += 1;
  if (redisFailureCount >= REDIS_FAILURE_THRESHOLD) {
    redisDisabledUntil = Date.now() + REDIS_CIRCUIT_BREAKER_MS;
    redisCircuitOpenedCount += 1;
    redisCircuitState = "open";
    redisHalfOpenProbeInFlight = false;
    bumpedForCurrentProbe = false;
    bumpCacheGeneration("circuit-open");
    logger.warn(
      "Redis",
      `Circuit breaker opened for ${REDIS_CIRCUIT_BREAKER_MS}ms after ${redisFailureCount} failures`
    );
    redisFailureCount = 0;
  }
}

function getHealthyRedisClient(): Redis | null {
  if (!generationAdopted) {
    // adopt 失敗（INCR 暫時性錯誤）時靠讀寫觸發節流重試，否則
    // 沒有任何操作能成功、markRedisSuccess 永遠不會觸發重試
    const client = getRedisClient();
    if (client && redisReady) void adoptRedisGeneration(client);
    return null;
  }
  const now = Date.now();

  if (redisCircuitState === "open") {
    if (redisDisabledUntil > now) {
      return null;
    }

    redisCircuitState = "half-open";
    redisHalfOpenProbeInFlight = false;
  }

  if (redisCircuitState === "half-open") {
    if (redisHalfOpenProbeInFlight) {
      return null;
    }
    redisHalfOpenProbeInFlight = true;
  }

  const client = getRedisClient();
  if (!client) {
    redisHalfOpenProbeInFlight = false;
    return null;
  }
  if (redisCircuitState === "closed") refreshGenerationThrottled(client);
  return client;
}

export function getRedisCircuitBreakerStats() {
  const now = Date.now();
  return {
    enabled: isRedisEnabled(),
    // ZE：LOADING 卡住時熔斷器顯示 closed 看似健康，加 ready
    // 旗標讓 admin 端分辨「已啟用但未就緒」與正常。
    ready: redisReady,
    open: isRedisCircuitOpen(),
    state: redisCircuitState,
    openUntil: redisDisabledUntil > now ? new Date(redisDisabledUntil).toISOString() : null,
    remainingOpenMs: Math.max(0, redisDisabledUntil - now),
    openedCount: redisCircuitOpenedCount,
    lastFailureReason: redisLastFailureReason,
    failureThreshold: REDIS_FAILURE_THRESHOLD,
    breakerWindowMs: REDIS_CIRCUIT_BREAKER_MS,
  };
}

function cacheKey(key: string): string {
  return `${CACHE_PREFIX}g${cacheGeneration}:${key}`;
}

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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
    return typeof result === "string" ? JSON.parse(result) : null;
  } catch (error) {
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
    markRedisFailure();
    return null;
  }
}

// 失效前先同步共用世代（不受 10 秒節流），避免落後實例刪不到新世代 key
async function syncGenerationBeforeInvalidation(client: Redis): Promise<void> {
  const raw = await client.get("bmad:cache-gen");
  const gen = raw ? Number(raw) : NaN;
  if (Number.isFinite(gen) && gen > cacheGeneration) {
    cacheGeneration = gen;
    lastGenerationRefreshAt = Date.now();
    onGenerationAdopted?.();
  }
}

export async function redisDeleteKey(key: string): Promise<void> {
  const client = getClientForInvalidation();
  if (!client) return;

  try {
    await syncGenerationBeforeInvalidation(client);
    await client.del(cacheKey(key));
    markRedisSuccess();
  } catch (error) {
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
  return scanDelete(`${CACHE_PREFIX}g${cacheGeneration}:${prefix}*`, client ?? undefined);
}

function tagKey(tag: string): string {
  return `${TAG_ZSET_PREFIX}g${cacheGeneration}:${tag}`;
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
      redisLastFailureReason =
        firstError instanceof Error ? firstError.message : String(firstError);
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
 * ARGV: [ttlMs, legacyTtlSeconds, json, ttlSeconds, ...expectedVersions]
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
    markRedisFailure();
    logger.warn("Redis", `Redis fill set failed for key=${redactCacheKeyForLog(key)}`, error);
    return "error";
  }
}

function lockKey(key: string): string {
  return `${CACHE_PREFIX}lock:g${cacheGeneration}:${key}`; // 鎖範圍與值空間世代一致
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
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
    redisLastFailureReason = error instanceof Error ? error.message : String(error);
    markRedisFailure();
    logger.warn(
      "Redis",
      `Redis lock release failed key=${redactCacheKeyForLog(fullLockKey)}`,
      error
    );
  }
}

export function getBullMQConnectionOptions(): RedisOptions | null {
  // 不能以 redisReady 為門檻。佇列 singleton 在模組載入
  // 時就選 adapter，而 initRedis 在 listen 後才跑，redisReady 當時必為
  // false，BullMQ 永遠選不到。改只看 REDIS_URL 是否設定，連線與重試
  // 交給 BullMQ/ioredis 自己處理。
  const redisUrl = getRedisUrl();
  if (!redisUrl) {
    return null;
  }

  try {
    const url = new URL(redisUrl);
    return {
      host: url.hostname,
      port: Number(url.port || 6379),
      username: url.username ? decodeURIComponent(url.username) : undefined,
      password: url.password ? decodeURIComponent(url.password) : undefined,
      db: url.pathname && url.pathname !== "/" ? Number(url.pathname.slice(1)) || 0 : 0,
      // producer 連線不可無限排隊。maxRetriesPerRequest
      // null + offline queue 預設開啟時，Redis 斷線會讓 queue.add/
      // getJobCounts 永遠不 resolve，匯出請求與 cron 入列卡死。
      // Worker 端在 adapter 內覆寫回 null（BullMQ 阻塞命令需要）。
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      enableReadyCheck: true,
      ...(url.protocol === "rediss:" ? { tls: {} } : {}),
    };
  } catch {
    logger.warn("Redis", "Invalid REDIS_URL for BullMQ, fallback to memory queue");
    return null;
  }
}
