import cron from "node-cron";
import { readEnv } from "../config/env-schema";
import type { ScheduledTask } from "node-cron";
import { prisma } from "../db/prisma";
import { cacheManager } from "../utils/cache-manager";
import { logger } from "../utils/logger";
import { awaitCronJitter } from "../utils/cron-task";
import { hashLogId } from "../utils/log-hash";
import { revenueSyncQueue, type RevenueSyncJobData } from "../utils/revenue-sync-queue";
import type { QueueAttemptInfo } from "../utils/queue-adapter";
import { isNonRetryableError } from "../utils/non-retryable-error";
import { retryDatabaseOperation } from "../utils/db-retry";
import { isTimeoutWithCode, withTimeout } from "../utils/timeout.utils";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";
import { armJobStuckWatchdog, recordJobRun } from "../utils/job-status";
import { API_TIMEOUT_MS } from "../utils/timeout.utils";
import { AccountType, TokenStatus } from "../types/db-values";

// 每個實況主的超時時間（毫秒）- 60 秒
const PER_STREAMER_TIMEOUT_MS = 60 * 1000;
// sync 後的清快取+prewarm 總逾時。內層 DB 查詢各有 20 秒
// withQueryTimeout、Redis 指令各有 2 秒 commandTimeout，正常最壞
// 約 40-60 秒；但 pending fill 合併、agg refresh 鎖鏈等未預期 await
// 永不返回時，concurrency 2 的 slot 會被永久占住、waiting 只增不減。
// 後段是 best-effort（prewarm allSettled、deleteRevenueCache 內部
// catch），逾時吞掉不 throw——不觸發 BullMQ 整 job 重試重做已寫入
// 的快照；被放棄的序列仍在背景依序 delete→prewarm。
const CACHE_PREWARM_TIMEOUT_MS = 60 * 1000;
const CACHE_PREWARM_TIMEOUT_MESSAGE = "REVENUE_CACHE_PREWARM_TIMEOUT";

// producer 的 success 只代表入列，worker 實際
// 成敗另記 sync-subscriptions-worker（不可寫回 producer 名稱：每名
// 只留最後一筆，單人失敗會蓋掉整輪入列結果）。以 UTC 日彙總每位
// 實況主最新狀態：成功=succeeded、不可重試（非 Affiliate/無 token
// 等，觀眾帳號亦會入列）=notFound 不降級、可重試未到最後一次=
// incomplete 立刻 partial、最後一次仍失敗=failed。重啟後 Map 清空
// （殘餘）；consecutiveUnsuccessfulRuns 按筆累加非按輪。
type WorkerOutcome = "succeeded" | "notFound" | "pending" | "failed";
const workerOutcomes = new Map<string, WorkerOutcome>();
let workerOutcomeDate = "";

function recordWorkerOutcome(streamerId: string, outcome: WorkerOutcome, error?: unknown): void {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== workerOutcomeDate) {
    workerOutcomeDate = today;
    workerOutcomes.clear();
  }
  // 當天已成功者不再被後續重試/重複入列降級
  if (workerOutcomes.get(streamerId) === "succeeded" && outcome !== "succeeded") return;
  workerOutcomes.set(streamerId, outcome);
  let succeeded = 0;
  let failed = 0;
  let notFound = 0;
  let pending = 0;
  for (const value of workerOutcomes.values()) {
    if (value === "succeeded") succeeded++;
    else if (value === "failed") failed++;
    else if (value === "notFound") notFound++;
    else pending++;
  }
  recordJobRun("sync-subscriptions-worker", {
    succeeded,
    failed,
    notFound,
    incomplete: pending > 0,
    error,
  });
}

/** 訂閱同步/prewarm 實作在 modules/streamer，jobs 不得 import
 * modules；由組合根 workers.ts 注入 revenueService（同一實例，in-flight
 * 去重與 controller 路徑共用）。 */
export interface RevenueSyncDeps {
  syncSubscriptionSnapshot: (streamerId: string) => Promise<void>;
  prewarmRevenueCache: (streamerId: string) => Promise<void>;
}

/**
 * revenue-sync 佇列處理器。註冊集中在 workers.ts 的 startWorkers()，
 * import 本模組不啟動 worker。
 */
export async function processRevenueSyncJob(
  data: RevenueSyncJobData,
  deps: RevenueSyncDeps,
  attempt: QueueAttemptInfo = { isFinalAttempt: false }
): Promise<void> {
  const { streamerId } = data;

  // 統一 withTimeout，訊息維持 Timeout after 60s（測試斷言）
  const syncPromise = deps.syncSubscriptionSnapshot(streamerId);
  try {
    await withTimeout(
      syncPromise,
      PER_STREAMER_TIMEOUT_MS,
      `Timeout after ${PER_STREAMER_TIMEOUT_MS / 1000}s`
    );
  } catch (error) {
    // 同步段失敗如實記 worker 狀態；可重試者靠佇列
    // 指數退避當天補跑（attempts 12，約 17 小時窗）
    recordWorkerOutcome(
      streamerId,
      isNonRetryableError(error) ? "notFound" : attempt.isFinalAttempt ? "failed" : "pending",
      error
    );
    // 逾時不取消背景同步，完成寫入後補清快取，
    // 否則期間重新填入的舊 subs/overview 留到 TTL 到期
    void syncPromise.then(
      () => {
        recordWorkerOutcome(streamerId, "succeeded");
        return cacheManager.deleteRevenueCache(streamerId);
      },
      () => {}
    );
    throw error;
  }
  recordWorkerOutcome(streamerId, "succeeded");

  // cron sync 後先清舊快取再 prewarm，否則使用者看到
  // 的是 sync 前的舊數字直到 TTL 到期。整段序列包總逾時，
  // 只吞自己的逾時（專屬錯誤碼比對，內層 TimeoutError
  // 同型別不可只 instanceof 判斷），其他錯誤照舊往外拋走佇列重試。
  try {
    await withTimeout(
      (async () => {
        await cacheManager.deleteRevenueCache(streamerId);
        await deps.prewarmRevenueCache(streamerId);
      })(),
      CACHE_PREWARM_TIMEOUT_MS,
      CACHE_PREWARM_TIMEOUT_MESSAGE,
      CACHE_PREWARM_TIMEOUT_MESSAGE
    );
  } catch (error) {
    if (!isTimeoutWithCode(error, CACHE_PREWARM_TIMEOUT_MESSAGE)) {
      throw error;
    }
    logger.warn(
      "Jobs",
      `revenue 清快取/prewarm 超過 ${CACHE_PREWARM_TIMEOUT_MS}ms 未完成，` +
        `先釋放佇列 slot（背景仍繼續）: streamer=${hashLogId(streamerId)}`
    );
  }

  logger.debug("Jobs", `已同步 ${streamerId} 的訂閱快照`);
}

/**
 * Sync Subscriptions Job
 * 每日同步訂閱快照
 * 頻率: 每天 UTC 00:20 (台灣時間 08:20)
 *
 * 使用 revenue-sync 佇列（BullMQ，Redis 不可用時 MemoryQueue fallback）：
 * - 併發控制（2 個同時處理）
 * - 重試機制（共 12 次嘗試含首次，30 秒起指數退避）
 */
const SYNC_SUBSCRIPTIONS_CRON = readEnv("SYNC_SUBSCRIPTIONS_CRON") ?? "20 0 * * *";
const CRON_JITTER_MAX_MS = readEnv("SYNC_SUBSCRIPTIONS_CRON_JITTER_MAX_MS");
const JOB_CIRCUIT_BREAKER_NAME = "sync-subscriptions";
// 卡住看門狗。本 job 無重入守衛，入列迴圈卡住時不
// record、不排補跑，當天快照靜默遺失。producer 已有
// commandTimeout 與 ready 閘門各 5 秒，單台入列有界；台數多時
// 序列逾時仍可累加。20 分鐘遠高於合法入列時間；不可取 30 分鐘——
// 與補跑排程同值會混淆判讀。看門狗只記 failure，補跑仍靠
// 本輪結束走 catch/錯誤路徑排程（卡死不結束仍需人工重啟）。
const JOB_STUCK_MS = 20 * 60 * 1000;

let retryScheduled = false;

/** 測試用：重置補跑排程狀態 */
export function __resetSyncSubscriptionsRetryForTesting(): void {
  retryScheduled = false;
  workerOutcomes.clear();
  workerOutcomeDate = "";
}

// 補跑排程共用。入列失敗、讀 DB 失敗、熔斷器跳過
// 都要補跑，否則當天訂閱快照遺失（快照日期是今天，隔天補不回來）。
// 跨過 UTC 日界線就放棄，避免寫到隔天。
function scheduleCatchUp(onlyIds?: string[]): void {
  if (retryScheduled) return;
  retryScheduled = true;
  const scheduledUtcDate = new Date().toISOString().slice(0, 10);
  setTimeout(
    () => {
      retryScheduled = false;
      if (new Date().toISOString().slice(0, 10) !== scheduledUtcDate) {
        logger.warn("Jobs", "Sync Subscriptions 補跑已跨 UTC 日界線，放棄");
        return;
      }
      void runSyncSubscriptionsOnce(onlyIds);
    },
    30 * 60 * 1000
  ).unref?.();
}

async function runSyncSubscriptionsOnce(onlyIds?: string[]): Promise<void> {
  await awaitCronJitter(CRON_JITTER_MAX_MS);

  if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
    logger.warn("Jobs", "Sync Subscriptions Job 暫停中（circuit breaker），跳過本輪");
    scheduleCatchUp();
    return;
  }

  logger.info("Jobs", "開始執行 Sync Subscriptions Job...");

  // 計數提到 try 外，外層 catch 也能如實記錄。
  // 本 job 只負責入列，success 代表入列成功（實際同步在 queue worker）。
  let addedCount = 0;
  let rejectedCount = 0;
  let errorCount = 0;
  let lastEnqueueError: unknown;
  // 卡住看門狗（熔斷略過路徑在上方已 return、不啟動）
  const disarmWatchdog = armJobStuckWatchdog(JOB_CIRCUIT_BREAKER_NAME, JOB_STUCK_MS);
  try {
    // 獲取所有有效 Token 的實況主（唯讀查詢在 retry 內層加
    // 逾時，卡住走 catch 記 failure 並排 30 分鐘補跑，當天快照
    // 還補得回來；TimeoutError 非 transient 不重試）
    const streamers = await retryDatabaseOperation(() =>
      withTimeout(
        prisma.streamer.findMany({
          where: {
            twitchTokens: {
              some: {
                ownerType: AccountType.STREAMER,
                status: TokenStatus.ACTIVE,
                // scope 拆分後純觀眾 token 無訂閱權限，入列只會
                // 每日重試失敗；只同步已升級授權的實況主。
                scopes: { contains: "channel:read:subscriptions" },
              },
            },
          },
          select: {
            id: true,
            displayName: true,
          },
        }),
        API_TIMEOUT_MS.LONG,
        "sync-subscriptions streamer query timed out"
      )
    );

    const targetStreamers = onlyIds ? streamers.filter((s) => onlyIds.includes(s.id)) : streamers;
    const rejectedIds: string[] = [];

    // 將所有實況主加入佇列
    for (const streamer of targetStreamers) {
      try {
        // payload 不帶顯示名稱，刪帳後 Redis 不殘留
        const jobId = await revenueSyncQueue.add({ streamerId: streamer.id });

        if (jobId) {
          addedCount++;
        } else {
          rejectedCount++;
          rejectedIds.push(streamer.id);
          // displayName 屬一般登入使用者，warn log 改記 hashLogId。
          logger.warn("Jobs", `無法加入同步任務 - 佇列已滿: streamer=${hashLogId(streamer.id)}`);
        }
      } catch (error) {
        // Redis 連線錯誤與佇列已滿區分，整批失敗要記 failure
        errorCount++;
        lastEnqueueError = error;
        logger.error("Jobs", `加入同步任務失敗: streamer=${hashLogId(streamer.id)}`, error);
      }
    }

    // getStatus 失敗（Redis 全斷）不能跳過下方補跑排程
    try {
      const status = await revenueSyncQueue.getStatus();
      logger.info(
        "Jobs",
        `Sync Subscriptions Job: 已加入 ${addedCount} 個任務到佇列, ${rejectedCount} 個被拒絕。` +
          `佇列狀態: ${status.queued} 排隊中, ${status.processing} 處理中`
      );
    } catch (error) {
      logger.warn("Jobs", "取得佇列狀態失敗（不影響補跑排程）", error);
    }
    if (errorCount === 0 && rejectedIds.length > 0) {
      // 佇列滿被拒者 30 分鐘後只補這些（整批重跑會再被塞滿）
      scheduleCatchUp(rejectedIds);
    }
    // 佇列滿被拒算 skipped（已排補跑，整輪 partial）；
    // getStatus 失敗只供 log、不降級，否則每日 job 黃一整天。
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: addedCount,
      failed: errorCount,
      skipped: rejectedCount,
      error: lastEnqueueError,
    });
    if (errorCount > 0) {
      recordJobFailure(
        JOB_CIRCUIT_BREAKER_NAME,
        // 帶 code 讓熔斷器計入（入列失敗屬連線類）
        Object.assign(new Error(`enqueue failed for ${errorCount} streamers`), {
          code: "ENQUEUE_FAILED",
        })
      );
      // 30 分鐘後補跑一輪（當天快照還補得回來）
      scheduleCatchUp();
    } else {
      recordJobSuccess(JOB_CIRCUIT_BREAKER_NAME);
    }
  } catch (error) {
    logger.error("Jobs", "Sync Subscriptions Job 執行失敗", error);
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: addedCount,
      failed: errorCount + 1,
      skipped: rejectedCount,
      error,
    });
    recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
    scheduleCatchUp();
  } finally {
    disarmWatchdog();
  }
}

/** 啟動補跑時間窗（UTC 00:20-02:00） */
export function shouldCatchUpOnStart(now: Date): boolean {
  const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return utcMinutes >= 20 && utcMinutes < 120;
}

export function startSyncSubscriptionsJob(): ScheduledTask {
  const task = cron.schedule(SYNC_SUBSCRIPTIONS_CRON, () => runSyncSubscriptionsOnce());
  // 任務延遲 10 分鐘才註冊，00:10-00:20 UTC 重啟會錯過當天 cron
  // 且無補跑；預設 cron 下，啟動落在 00:20-02:00 UTC 補跑一次
  // （快照同日覆寫冪等）。
  if (readEnv("SYNC_SUBSCRIPTIONS_CRON") === undefined) {
    if (shouldCatchUpOnStart(new Date())) {
      logger.info("Jobs", "Sync Subscriptions 啟動補跑（可能錯過 00:20 UTC cron）");
      void runSyncSubscriptionsOnce();
    }
  }
  return task;
}
