/**
 * redis-client 核心（AEH 拆分）：連線生命週期、熔斷器與 cache 世代的
 * 唯一狀態擁有者。職責子模組（cache/invalidation/tags/lock/bullmq）
 * 只 import 本檔的 helper，core 不 import 子模組，避免循環與兩份狀態。
 * 外部呼叫端一律 import facade（redis-client.ts），不得直接 import 子模組，
 * 否則會繞過既有 jest.mock("../redis-client")。
 */
import Redis from "ioredis";
import { logger } from "./logger";
import { createThrottledWarn } from "./throttled-warn";
import { readEnv } from "../config/env-schema";

// G1：WARN log 的 key/tag/pattern 一律經 redactCacheKeyForLog，不寫出 viewerId 等 id

export const CACHE_PREFIX = "bmad:cache:";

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

/**
 * half-open 期間失效命令拿不到 client 被靜默丟棄，
 * 舊值留在目前世代。拿不到 client 且 Redis 曾就緒時 bump 世代，
 * 讓被跳過的失效以世代切換涵蓋。
 */
export function getClientForInvalidation(): Redis | null {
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

// 非斷線類失效錯誤（MISCONF/READONLY）讀取仍成功、
// 熔斷永遠開不了，失效會靜默遺失。失效命令失敗直接 bump 世代
export function markInvalidationFailure(): void {
  markRedisFailure();
  bumpCacheGeneration("invalidation-failed");
}

// 連上 Redis 時採用共用世代：首次 adopt 或遺失過失效時 INCR，
// 同程序乾淨重連只 GET 採用較大值，避免全叢集清快取；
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

export function getRedisUrl(): string | null {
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

export function markRedisSuccess(): void {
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

export function markRedisFailure(): void {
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

export function getHealthyRedisClient(): Redis | null {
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

export function cacheKey(key: string): string {
  return `${CACHE_PREFIX}g${cacheGeneration}:${key}`;
}

// 子模組記錄失敗原因的唯一入口。與 mark*Failure 分開：
// pipeline 單指令錯誤與 deleteByPrefix 世代同步失敗刻意不記原因，
// 合併會改變 admin 看到的 lastFailureReason。
export function recordRedisFailureReason(error: unknown): void {
  redisLastFailureReason = error instanceof Error ? error.message : String(error);
}

// 世代只能在組 key 當下讀取（失效路徑先 sync 世代才組 key），
// 不可先存成變數跨 await 使用。
export function currentCacheGeneration(): number {
  return cacheGeneration;
}

// 失效前先同步共用世代（不受 10 秒節流），避免落後實例刪不到新世代 key
export async function syncGenerationBeforeInvalidation(client: Redis): Promise<void> {
  const raw = await client.get("bmad:cache-gen");
  const gen = raw ? Number(raw) : NaN;
  if (Number.isFinite(gen) && gen > cacheGeneration) {
    cacheGeneration = gen;
    lastGenerationRefreshAt = Date.now();
    onGenerationAdopted?.();
  }
}
