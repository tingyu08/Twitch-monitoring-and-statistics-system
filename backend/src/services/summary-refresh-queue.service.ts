/**
 * 摘要刷新佇列 + follow-sync 維護狀態（第 6 輪審查 WI / ARC-7）。
 *
 * 原本藏在 jobs/sync-user-follows.job.ts（69-470 行）：pending/inFlight
 * 集合、debounce timer、失敗重試上限、Redis/檔案持久化、live-status
 * 合併刷新。抽到 services 後，實際刷新實作以依賴注入註冊
 * （jobs/summary-refresh-wiring.ts）：摘要實作已下移 services/viewer-summary-refresh、
 * live 實作在 jobs，services 依 ARC-2 不得直接 import 兩者。
 *
 * AEP #53 查證：本佇列維護的不是 summary 直播欄位（已停維護、
 * 讀取以 channels 為準），而是仍被採用的摘要列本身（刪取消追蹤後
 * 的 stale 列、followedAt/messageCount fallback、isExternal 優先序、
 * 總量與匯出欄位、清 viewer 快取）與 channels 的 live-status 合併
 * 刷新；刪佇列會讓 stale 頻道靠 summary 聯集永遠留在列表。
 * AEZ 評估「刪 stale 列改 follow-sync 集合式 DELETE」結論不做：
 * 刪 stale 只是本佇列職責之一（重建摘要列、清快取、live-status
 * 合併、lifetime 失敗重試入口、多實例合併與關機持久化都在此），
 * 多一條刪除路徑也省不掉佇列，只多一份要保持一致的刪除語意。
 *
 * handler 未註冊時：不 throw、不出隊、不清 live 旗標，待辦照常持久化，
 * 只 log 一次 error；註冊時若有待辦自動補排 timer。逐筆 throw 會被
 * 當成刷新失敗，滿上限就放棄並記 completed，Redis 合併會把 id 從
 * 共用待辦刪掉——所以守衛放在出隊/清旗標之前。
 */

import { mkdir, readFile, rename, writeFile } from "fs/promises";
import path from "path";
import { armJobStuckWatchdog, recordJobRun } from "../utils/job-status";
import { hashLogId } from "../utils/log-hash";
import { logger } from "../utils/logger";
import { runWithoutRequestContext } from "../utils/request-context";
import { runWithBackgroundDb } from "../db/db-context";
import { cacheManager } from "../utils/cache-manager";
import { importPLimit } from "../utils/esm-import";
import { isRedisEnabled, redisGetJsonRaw, redisMergeFollowSyncState } from "../utils/redis-client";
import { readEnv } from "../config/env-schema";

export interface SummaryRefreshHandlers {
  refreshSummary: (viewerId: string) => Promise<void>;
  refreshLiveStatus: () => Promise<void>;
}

let handlers: SummaryRefreshHandlers | null = null;
let warnedUnregistered = false;

function warnUnregisteredOnce(): void {
  if (warnedUnregistered) return;
  warnedUnregistered = true;
  logger.error("Jobs", "摘要刷新 handler 未註冊（summary-refresh-wiring 未載入），待辦保留不執行");
}

/** 由 jobs/summary-refresh-wiring.ts 在模組載入時註冊；重複註冊以最後一次為準。 */
export function registerSummaryRefreshHandlers(next: SummaryRefreshHandlers): void {
  handlers = next;
  warnedUnregistered = false;
  if (pendingSummaryRefreshViewerIds.size > 0) {
    scheduleSummaryFlushTimer();
  }
  if (liveStatusRefreshPendingFlag) {
    scheduleLiveStatusRefresh();
  }
}

const SUMMARY_REFRESH_DEBOUNCE_MS = readEnv("SUMMARY_REFRESH_DEBOUNCE_MS");
const SUMMARY_REFRESH_BATCH_SIZE = readEnv("SUMMARY_REFRESH_BATCH_SIZE");
const SUMMARY_REFRESH_CONCURRENCY = readEnv("SUMMARY_REFRESH_CONCURRENCY");
const LIVE_STATUS_REFRESH_DEBOUNCE_MS = readEnv("LIVE_STATUS_REFRESH_DEBOUNCE_MS");
// 部署重建容器會丟棄容器內 tmp；正式環境以 FOLLOW_SYNC_STATE_PATH
// 指向 volume 掛載路徑（見 deploy/vps/README.md），未設才用 cwd/tmp
const FOLLOW_SYNC_MAINTENANCE_STATE_PATH =
  readEnv("FOLLOW_SYNC_STATE_PATH") ??
  path.join(process.cwd(), "tmp", "follow-sync-maintenance-state.json");
const FOLLOW_SYNC_MAINTENANCE_STATE_CACHE_KEY = "jobs:follow-sync:maintenance-state";
const FOLLOW_SYNC_MAINTENANCE_STATE_TTL_SECONDS = 24 * 60 * 60;

// 單一 viewer 摘要刷新失敗的最多嘗試次數（含第一次）。
const SUMMARY_REFRESH_MAX_ATTEMPTS = readEnv("SUMMARY_REFRESH_MAX_ATTEMPTS");

// ZF：flush 無進展看門狗。任一 viewer await 永不返回時 batch 的
// Promise.all 永不完成、isSummaryRefreshFlushing 永不清除、pending
// 只增不減且無 log/health 訊號。合法 flush 時長隨 pending 數線性
// 增長（大 flush 是常態），固定總時長或依人數縮放都會誤報或太晚
// 響；改判「連續無任何 viewer 完成」：單一 viewer 有界最壞約
// 85 秒（取連線+等鎖 20 秒+tx maxWait 6 秒/timeout 15 秒+兩次
// invalidateTag），5 分鐘約 3.5 倍。每位 viewer 結束（成功或失敗）
// 重新 arm；不釋放守衛、不包 per-viewer 逾時（寫入 race+被放棄
// 查詢占連線池，YY 先例），卡住靠 health degraded 讓人重啟。
// ZL：ensureMaintenanceStateLoaded 與 persist 的卡住/失敗可見性
// 由下方有界等待 + summary-refresh-persist 獨立記帳涵蓋。
const SUMMARY_REFRESH_NO_PROGRESS_MS = 5 * 60 * 1000;

// ZL：維護狀態載入有界等待。Redis 命令有 commandTimeout 2 秒，
// 但 readFile（volume 卡住）無界；載入永不 settle 時 flush 入口
// （看門狗未 arm）、live flush、關機、persist 全無限等。不取消
// 底層載入（標 loaded 會讓 persist 覆寫未讀舊待辦），只讓
// awaiter 10 秒後先行；晚到載入照常補入 pending 並排 timer。
const MAINTENANCE_STATE_LOAD_WAIT_MS = 10 * 1000;
// 關機總期限 10 秒且 stopAllJobs 是 void 呼叫，載入/persist
// 等待要更短，否則期限到先被砍、persist 根本沒執行。
const MAINTENANCE_STATE_SHUTDOWN_LOAD_WAIT_MS = 2 * 1000;
const MAINTENANCE_STATE_SHUTDOWN_PERSIST_WAIT_MS = 5 * 1000;
// ZL：flush/live 結尾 persist 有界等待，寫入卡住不永久佔守衛；
// 底層續跑，persisting 旗標只由底層放（同 pid tmp 檔不可併發寫）。
const MAINTENANCE_STATE_PERSIST_WAIT_MS = 10 * 1000;
// ZL：persist 卡住看門狗。合法最壞約載入等待 10 秒 + Redis
// commandTimeout 2 秒 + 檔案寫入，30 秒不誤報；schedule 路徑
// void persist 原本無任何涵蓋。
const MAINTENANCE_STATE_PERSIST_STUCK_MS = 30 * 1000;
// ZL：flush 本體拋錯（如 importPLimit）的重排最小退避。
// debounce 允許 0，無下限會熱迴圈重試 + 洗 log。
const SUMMARY_REFRESH_ERROR_BACKOFF_MS = 30 * 1000;

function delayUnref(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

interface SummaryFlushCounts {
  succeeded: number;
  /** 達嘗試上限放棄者（才算 failed）。 */
  abandoned: number;
  /** 失敗放回 pending 等重試者（incomplete，不算 failed）。 */
  retried: number;
  lastError?: unknown;
}

const pendingSummaryRefreshViewerIds = new Set<string>();
// 已從 pending 取出、正在刷新的 viewer。持久化時與 pending
// 合併寫入，關機 flush 時進行中的 id 不會遺失；每筆成功或放回/放棄後才移除。
const inFlightSummaryRefreshViewerIds = new Set<string>();
const summaryRefreshFailureCounts = new Map<string, number>();
let summaryRefreshTimer: NodeJS.Timeout | null = null;
let liveStatusRefreshTimer: NodeJS.Timeout | null = null;
let isLiveStatusRefreshing = false;
let liveStatusRefreshPendingFlag = false;
let liveStatusClearedAt = 0;
const adoptedSummaryViewerAddedAt = new Map<string, number>();
let maintenanceStateLoaded = false;
let maintenanceStateLoading: Promise<void> | null = null;
// ZL：與本次載入綁定的有界等待（逾時 resolve 並 warn 一次）；
// 之後 awaiter 直接先行，不再每次重等 10 秒。
let maintenanceStateLoadWait: Promise<void> | null = null;
// ZL：載入未完成時 persist 跳過檔案寫入（見 persist），載入
// 完成後補 persist 一次，待辦不靠下次 flush 才落盤。
let maintenanceStatePersistSkippedWhileLoading = false;
let maintenanceStatePersisting = false;
let maintenanceStatePersistQueued = false;
// ZL：persist 進行中時呼叫者等 queued 重跑完成才 resolve，
// flush 結尾/關機的 persist 才真的含自己狀態落盤。
let maintenanceStatePersistWaiters: Array<() => void> = [];
// 本實例上次寫出的 payload 快照，只採用遠端新增的 id
// 本實例完成時間，遠端快照比完成舊的 id 不再採用（防多實例乒乓）
const completedSummaryViewerAt = new Map<string, number>();
const completedSinceWriteSummaryViewerIds = new Map<string, number>();

async function ensureMaintenanceStateLoaded(maxWaitMs?: number): Promise<void> {
  if (maintenanceStateLoaded) {
    return;
  }

  if (!maintenanceStateLoading) {
    const loading = (async () => {
      try {
        let parsed: {
          pendingSummaryViewerIds?: string[];
          liveStatusRefreshPending?: boolean;
        } | null = null;

        if (isRedisEnabled()) {
          parsed = await redisGetJsonRaw<{
            pendingSummaryViewerIds?: string[];
            liveStatusRefreshPending?: boolean;
          }>(FOLLOW_SYNC_MAINTENANCE_STATE_CACHE_KEY);
        }

        if (!parsed) {
          const raw = await readFile(FOLLOW_SYNC_MAINTENANCE_STATE_PATH, "utf8");
          parsed = JSON.parse(raw) as {
            pendingSummaryViewerIds?: string[];
            liveStatusRefreshPending?: boolean;
          };
        }

        for (const viewerId of Array.isArray(parsed.pendingSummaryViewerIds)
          ? parsed.pendingSummaryViewerIds
          : []) {
          if (viewerId) {
            pendingSummaryRefreshViewerIds.add(viewerId);
          }
        }

        if (parsed.liveStatusRefreshPending) {
          scheduleLiveStatusRefresh();
        }

        // 關機存下的 summary 待辦重啟後要排 flush，
        // 否則要等之後別人的追蹤變動才會一起刷新，summary 一直是舊的。
        if (pendingSummaryRefreshViewerIds.size > 0) {
          scheduleSummaryFlushTimer();
        }
      } catch (error) {
        // 檔案不存在屬正常；其他錯誤（權限/損壞）要留 log
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
          logger.warn("SyncUserFollows", "Failed to load maintenance state", error);
        }
      } finally {
        maintenanceStateLoaded = true;
      }
    })();
    maintenanceStateLoading = loading;
    // ZL：有界等待與本次載入綁定，逾時只 warn 一次、awaiter
    // 先行；底層載入不取消，loaded 只在底層 finally 設。
    maintenanceStateLoadWait = Promise.race([
      loading,
      delayUnref(MAINTENANCE_STATE_LOAD_WAIT_MS).then(() => {
        if (!maintenanceStateLoaded) {
          logger.warn(
            "Jobs",
            `維護狀態載入超過 ${MAINTENANCE_STATE_LOAD_WAIT_MS}ms 未完成，先行處理（底層載入續跑）`
          );
        }
      }),
    ]);
    const onSettled = (): void => {
      if (maintenanceStateLoading === loading) {
        maintenanceStateLoading = null;
        maintenanceStateLoadWait = null;
      }
      if (maintenanceStatePersistSkippedWhileLoading) {
        maintenanceStatePersistSkippedWhileLoading = false;
        void persistMaintenanceState().catch((err) =>
          logger.warn("Jobs", "persistMaintenanceState failed after maintenance state load", err)
        );
      }
    };
    void loading.then(onSettled, onSettled);
  }

  const wait = maintenanceStateLoadWait ?? Promise.resolve();
  if (maxWaitMs !== undefined) {
    await Promise.race([wait, delayUnref(maxWaitMs)]);
  } else {
    await wait;
  }
}

// WI 整合：自 persistMaintenanceState 抽出（complexity 合規），語意不變——
// 採納其他實例合併進來的待刷新 id（已完成/已在佇列/處理中者跳過）。
function adoptMergedPendingSummaryIds(merged: {
  pendingSummaryViewerIds: string[];
  pendingSummaryViewerAddedAt?: Record<string, number>;
  updatedAt: number;
}): void {
  for (const viewerId of Array.isArray(merged.pendingSummaryViewerIds)
    ? merged.pendingSummaryViewerIds
    : []) {
    if (
      viewerId &&
      (completedSummaryViewerAt.get(viewerId) ?? 0) <
        (merged.pendingSummaryViewerAddedAt?.[viewerId] ?? merged.updatedAt) &&
      !pendingSummaryRefreshViewerIds.has(viewerId) &&
      !inFlightSummaryRefreshViewerIds.has(viewerId)
    ) {
      pendingSummaryRefreshViewerIds.add(viewerId);
      const addedAt = merged.pendingSummaryViewerAddedAt?.[viewerId];
      if (addedAt) adoptedSummaryViewerAddedAt.set(viewerId, addedAt);
    }
  }
}

async function persistMaintenanceState(): Promise<void> {
  if (maintenanceStatePersisting) {
    maintenanceStatePersistQueued = true;
    // ZL：等 queued 重跑完成才 resolve（重跑快照才含呼叫者
    // 當下狀態）；舊寫法立刻 return，flush/關機誤以為已落盤。
    return new Promise<void>((resolve) => {
      maintenanceStatePersistWaiters.push(resolve);
    });
  }

  maintenanceStatePersisting = true;
  try {
    await persistMaintenanceStateOnce();
  } finally {
    maintenanceStatePersisting = false;
    if (maintenanceStatePersistQueued) {
      maintenanceStatePersistQueued = false;
      const waiters = maintenanceStatePersistWaiters;
      maintenanceStatePersistWaiters = [];
      try {
        await persistMaintenanceState();
      } finally {
        for (const resolve of waiters) {
          resolve();
        }
      }
    }
  }
}

// ZL：flush/live/關機結尾有界等待 persist；逾時先行釋放守衛，
// 底層續跑並由 summary-refresh-persist 記帳/看門狗呈現結果。
async function persistMaintenanceStateBounded(
  waitMs: number = MAINTENANCE_STATE_PERSIST_WAIT_MS
): Promise<void> {
  let timedOut = false;
  await Promise.race([
    persistMaintenanceState(),
    delayUnref(waitMs).then(() => {
      timedOut = true;
    }),
  ]);
  if (timedOut) {
    logger.warn("Jobs", `維護狀態持久化超過 ${waitMs}ms 未完成，先行處理（底層續跑）`);
  }
}

async function persistMaintenanceStateOnce(): Promise<void> {
  // ZL：每次實際執行獨立記帳（summary-refresh-persist）：
  // Redis/檔案各計一目標，merged===null（Redis 失敗回 null
  // 不 throw）算失敗；全成功 success、壞一個 partial、全壞
  // failure，下次成功自動恢復，不污染 summary-refresh 結果。
  const disarmWatchdog = armJobStuckWatchdog(
    "summary-refresh-persist",
    MAINTENANCE_STATE_PERSIST_STUCK_MS,
    () =>
      `pending=${pendingSummaryRefreshViewerIds.size} ` +
      `inFlight=${inFlightSummaryRefreshViewerIds.size} loaded=${maintenanceStateLoaded}`
  );
  let succeeded = 0;
  let failed = 0;
  let lastError: unknown;
  try {
    // YG：載入未完成就快照會漏掉檔案/Redis 裡的舊待辦，寫回後舊待辦
    // 被蓋掉（此時被 kill 就遺失）。等載入完成再快照；載入路徑呼叫
    // persist 都是 void 不 await，不會死鎖。ZL：等待有界（10 秒），
    // 逾時仍未載入時只做 Redis merge、跳過檔案——寫入目標與卡住的
    // readFile 同目錄多半也卡，且慢讀時 rename 會毀掉未讀舊待辦。
    if (maintenanceStateLoadWait) {
      await maintenanceStateLoadWait;
    }
    const statePayload = {
      pendingSummaryViewerIds: Array.from(
        new Set([...pendingSummaryRefreshViewerIds, ...inFlightSummaryRefreshViewerIds])
      ),
      liveStatusRefreshPending:
        liveStatusRefreshPendingFlag || Boolean(liveStatusRefreshTimer) || isLiveStatusRefreshing,
      updatedAt: Date.now(),
    };

    if (isRedisEnabled()) {
      // Lua 原子合併，避免並發覆蓋其他實例的待刷新 id
      const completedSnapshot = Array.from(
        completedSinceWriteSummaryViewerIds,
        ([id, completedAt]) => ({ id, completedAt })
      );
      const merged = await redisMergeFollowSyncState(
        FOLLOW_SYNC_MAINTENANCE_STATE_CACHE_KEY,
        statePayload.pendingSummaryViewerIds.map((id) => ({
          id,
          addedAt: adoptedSummaryViewerAddedAt.get(id),
        })),
        completedSnapshot,
        statePayload.liveStatusRefreshPending,
        liveStatusClearedAt,
        FOLLOW_SYNC_MAINTENANCE_STATE_TTL_SECONDS
      );
      if (merged) {
        succeeded += 1;
        for (const { id, completedAt } of completedSnapshot) {
          if (completedSinceWriteSummaryViewerIds.get(id) === completedAt) {
            completedSinceWriteSummaryViewerIds.delete(id);
          }
        }
        adoptMergedPendingSummaryIds(merged);
        if (pendingSummaryRefreshViewerIds.size > 0) {
          scheduleSummaryFlushTimer();
        }
      } else {
        failed += 1;
        lastError ??= new Error("Redis maintenance state merge unavailable");
        logger.warn("Jobs", "無法持久化 follow-sync 維護狀態至 Redis（merge 回 null）");
      }
    }

    if (!isRedisEnabled()) {
      completedSinceWriteSummaryViewerIds.clear();
    }
    if (!maintenanceStateLoaded) {
      failed += 1;
      maintenanceStatePersistSkippedWhileLoading = true;
      lastError ??= new Error("Maintenance state not loaded yet, file persist skipped");
      logger.warn("Jobs", "維護狀態尚未載入完成，跳過檔案持久化（載入完成後補寫）");
    } else {
      try {
        await mkdir(path.dirname(FOLLOW_SYNC_MAINTENANCE_STATE_PATH), { recursive: true });
        // 原子寫入（暫存檔 + rename）。直接 writeFile 時程序
        // 在寫入中途被 kill（部署強制退出/OOM）會留下半截 JSON，下次啟動
        // 解析失敗、整份待刷新狀態遺失（無 Redis 時檔案是唯一持久化來源）。
        const tmpPath = `${FOLLOW_SYNC_MAINTENANCE_STATE_PATH}.tmp-${process.pid}`;
        await writeFile(tmpPath, JSON.stringify(statePayload, null, 2), "utf8");
        await rename(tmpPath, FOLLOW_SYNC_MAINTENANCE_STATE_PATH);
        succeeded += 1;
      } catch (error) {
        failed += 1;
        lastError = error;
        logger.warn("Jobs", "無法持久化 follow-sync 維護狀態", error);
      }
    }
  } catch (error) {
    failed += 1;
    lastError = error;
    logger.warn("Jobs", "無法持久化 follow-sync 維護狀態", error);
  } finally {
    disarmWatchdog();
    recordJobRun("summary-refresh-persist", { succeeded, failed, error: lastError });
  }
}

// flush in-flight 旗標，避免 timer 在上一輪尚未跑完時觸發第二輪重疊執行
let isSummaryRefreshFlushing = false;

async function flushPendingSummaryRefreshes(): Promise<void> {
  await ensureMaintenanceStateLoaded();

  // 已有一輪在跑就直接返回；新加入的 pending 由進行中那輪結束時重排 timer。
  if (isSummaryRefreshFlushing) {
    return;
  }

  if (pendingSummaryRefreshViewerIds.size === 0) {
    await persistMaintenanceStateBounded();
    return;
  }

  // WI：handler 未註冊不出隊（見檔頭），pending 保留、失敗次數不增。
  if (!handlers) {
    warnUnregisteredOnce();
    return;
  }

  isSummaryRefreshFlushing = true;
  // ZF：看門狗在取得守衛且通過空佇列/handler 檢查後才 arm，
  // 維持「有 arm 就一定有 record」；flush 結尾 persist 仍在
  // 守衛內，一併涵蓋。每位 viewer 完成時 noteProgress 重新 arm。
  const counts: SummaryFlushCounts = { succeeded: 0, abandoned: 0, retried: 0 };
  let flushFinished = false;
  let flushFailed = false;
  const armWatchdog = (): (() => void) =>
    armJobStuckWatchdog(
      "summary-refresh",
      SUMMARY_REFRESH_NO_PROGRESS_MS,
      () =>
        `pending=${pendingSummaryRefreshViewerIds.size} ` +
        `inFlight=${inFlightSummaryRefreshViewerIds.size} ` +
        `succeeded=${counts.succeeded} abandoned=${counts.abandoned} retried=${counts.retried}`
    );
  let disarmWatchdog = armWatchdog();
  const noteProgress = (): void => {
    if (flushFinished) {
      return;
    }
    disarmWatchdog();
    disarmWatchdog = armWatchdog();
  };
  try {
    await runSummaryRefreshFlush(noteProgress, counts);
    // ZF：計數語意——failed 只算達上限放棄者；放回重試者以
    // incomplete 記 partial（單人 flush 第一次失敗若算 failed，
    // succeeded=0 會立刻 failure 降 health）。整輪全放棄才
    // failure，此時至少已連續失敗 SUMMARY_REFRESH_MAX_ATTEMPTS 次。
    recordJobRun("summary-refresh", {
      succeeded: counts.succeeded,
      failed: counts.abandoned,
      incomplete: counts.retried > 0,
      error: counts.lastError,
    });
  } catch (error) {
    // flush 本體拋錯（如 importPLimit）也要 record，否則舊的
    // JOB_STUCK 殘留、或卡住被誤認已恢復。記錄後照舊往外拋。
    flushFailed = true;
    recordJobRun("summary-refresh", {
      succeeded: counts.succeeded,
      failed: counts.abandoned + 1,
      incomplete: counts.retried > 0,
      error,
    });
    throw error;
  } finally {
    flushFinished = true;
    disarmWatchdog();
    isSummaryRefreshFlushing = false;
    // ZL：重排 timer 移進 finally，拋錯路徑也走得到（舊寫法在
    // try/catch 之後，rethrow 時不可達，pending 卡到下個事件）。
    // 有失敗放回（或刷新期間新加入）的 viewer 時重排；debounce
    // 當重試退避，本體拋錯另加最小退避防 debounce=0 熱迴圈。
    if (pendingSummaryRefreshViewerIds.size > 0) {
      scheduleSummaryFlushTimer(flushFailed ? SUMMARY_REFRESH_ERROR_BACKOFF_MS : 0);
    }
  }
}

async function runSummaryRefreshFlush(
  noteProgress: () => void,
  counts: SummaryFlushCounts
): Promise<void> {
  // WI：flush 入口已守衛 handler 存在，這裡取本地參照避免 non-null assertion
  const refreshSummary = handlers?.refreshSummary;
  if (!refreshSummary) {
    warnUnregisteredOnce();
    return;
  }
  // ZL：先 import 並建好 limiter 再取快照出隊。舊順序先 clear
  // 移入 inFlight 才 import，拋錯時逐筆 finally 永不跑，inFlight
  // 永不清除、pending 為空不排 timer，id 在程序內永久遺失。
  // import 期間新加入的 id 也一起進這輪。
  const { default: pLimit } = await importPLimit();
  const limit = pLimit(Math.max(1, SUMMARY_REFRESH_CONCURRENCY));

  const viewerIds = Array.from(pendingSummaryRefreshViewerIds);
  pendingSummaryRefreshViewerIds.clear();
  for (const viewerId of viewerIds) {
    inFlightSummaryRefreshViewerIds.add(viewerId);
  }

  for (let i = 0; i < viewerIds.length; i += SUMMARY_REFRESH_BATCH_SIZE) {
    const batch = viewerIds.slice(i, i + SUMMARY_REFRESH_BATCH_SIZE);
    await Promise.all(
      batch.map((viewerId) =>
        limit(async () => {
          try {
            await refreshSummary(viewerId);
            await cacheManager.invalidateTag(`viewer:${viewerId}`);
            counts.succeeded += 1;
            summaryRefreshFailureCounts.delete(viewerId);
            // 先 delete 再 set 更新插入序，上限淘汰不刪剛完成的項目
            completedSummaryViewerAt.delete(viewerId);
            completedSummaryViewerAt.set(viewerId, Date.now());
            completedSinceWriteSummaryViewerIds.delete(viewerId);
            completedSinceWriteSummaryViewerIds.set(viewerId, Date.now());
            // Redis 長期不健康時比照 completedSummaryViewerAt 加上限，
            // 避免 Map 無限長且每次 persist 全量序列化
            while (completedSinceWriteSummaryViewerIds.size > 10000) {
              const oldest = completedSinceWriteSummaryViewerIds.keys().next().value;
              if (!oldest) break;
              completedSinceWriteSummaryViewerIds.delete(oldest);
            }
            adoptedSummaryViewerAddedAt.delete(viewerId);
            if (completedSummaryViewerAt.size > 10000) {
              // 依插入順序從頭淘汰，避免每筆全掃
              for (const id of completedSummaryViewerAt.keys()) {
                if (completedSummaryViewerAt.size <= 10000) break;
                completedSummaryViewerAt.delete(id);
              }
            }
          } catch (error) {
            // 失敗不再直接丟掉，放回 pending 等下一輪重試，
            // 超過嘗試上限才放棄（避免永久失敗的 viewer 無限重排）。
            // viewerId 以 hashLogId 短 hash 記錄，不留明文。
            const attempts = (summaryRefreshFailureCounts.get(viewerId) ?? 0) + 1;
            counts.lastError = error;
            if (attempts < SUMMARY_REFRESH_MAX_ATTEMPTS) {
              counts.retried += 1;
              summaryRefreshFailureCounts.set(viewerId, attempts);
              pendingSummaryRefreshViewerIds.add(viewerId);
              logger.warn(
                "Jobs",
                `刷新 viewer summary 失敗（第 ${attempts}/${SUMMARY_REFRESH_MAX_ATTEMPTS} 次，稍後重試）: viewer=${hashLogId(viewerId)}`,
                error
              );
            } else {
              counts.abandoned += 1;
              summaryRefreshFailureCounts.delete(viewerId);
              completedSummaryViewerAt.set(viewerId, Date.now());
              completedSinceWriteSummaryViewerIds.set(viewerId, Date.now());
              // Redis 長期不健康時比照 completedSummaryViewerAt 加上限，
              // 避免 Map 無限長且每次 persist 全量序列化
              while (completedSinceWriteSummaryViewerIds.size > 10000) {
                const oldest = completedSinceWriteSummaryViewerIds.keys().next().value;
                if (!oldest) break;
                completedSinceWriteSummaryViewerIds.delete(oldest);
              }
              adoptedSummaryViewerAddedAt.delete(viewerId);
              logger.warn(
                "Jobs",
                `刷新 viewer summary 失敗，已達嘗試上限 ${SUMMARY_REFRESH_MAX_ATTEMPTS} 次，放棄: viewer=${hashLogId(viewerId)}`,
                error
              );
            }
          } finally {
            inFlightSummaryRefreshViewerIds.delete(viewerId);
            // ZF：成功或失敗都算進展，重置無進展看門狗
            noteProgress();
          }
        })
      )
    );
  }

  await persistMaintenanceStateBounded();
}

function scheduleSummaryFlushTimer(minDelayMs: number = 0): void {
  // WI：handler 未註冊不排 timer（persist 的 Redis 合併也會走到這裡，
  // 不擋會每 debounce 空轉）；註冊時 register 會補排。
  if (!handlers) {
    warnUnregisteredOnce();
    return;
  }
  if (summaryRefreshTimer) {
    // ZL：錯誤退避比既有 timer 晚時改排，否則 debounce=0 的
    // 既有 timer 會繞過最小退避熱迴圈。
    if (minDelayMs <= SUMMARY_REFRESH_DEBOUNCE_MS) {
      return;
    }
    clearTimeout(summaryRefreshTimer);
    summaryRefreshTimer = null;
  }
  summaryRefreshTimer = setTimeout(
    () => {
      summaryRefreshTimer = null;
      // ADP（rescore-2 #10）：摘要刷新是背景工作，timer 由登入流程
      // 與 job 共用排程，flush 入口明確走 job 連線池，不看誰先排。
      // AEJ（#64）：timer 可能繼承排程請求的 context，清掉再 flush。
      void runWithoutRequestContext(() =>
        runWithBackgroundDb(() => flushPendingSummaryRefreshes())
      ).catch((err) =>
        logger.warn("Jobs", "flushPendingSummaryRefreshes failed in timer callback", err)
      );
    },
    Math.max(SUMMARY_REFRESH_DEBOUNCE_MS, minDelayMs)
  );
  summaryRefreshTimer.unref?.();
}

export function scheduleSummaryRefresh(viewerId: string): void {
  void ensureMaintenanceStateLoaded().catch((err) =>
    logger.warn("Jobs", "ensureMaintenanceStateLoaded failed in scheduleSummaryRefresh", err)
  );
  adoptedSummaryViewerAddedAt.delete(viewerId);
  pendingSummaryRefreshViewerIds.add(viewerId);
  void persistMaintenanceState().catch((err) =>
    logger.warn("Jobs", "persistMaintenanceState failed in scheduleSummaryRefresh", err)
  );

  scheduleSummaryFlushTimer();
}

/**
 * 讓其他 job（lifetime stats）把摘要刷新失敗的 viewer 交給
 * 這裡的 pending 佇列重試（沿用 debounce、嘗試上限與關機持久化）。
 */
export function queueViewerSummaryRefresh(viewerId: string): void {
  scheduleSummaryRefresh(viewerId);
}

async function flushLiveStatusRefresh(): Promise<void> {
  await ensureMaintenanceStateLoaded();

  // WI：handler 未註冊不清 pending 旗標/不清 clearedAt，註冊後補排。
  const refreshLiveStatus = handlers?.refreshLiveStatus;
  if (!refreshLiveStatus) {
    warnUnregisteredOnce();
    return;
  }

  if (isLiveStatusRefreshing) {
    return;
  }

  isLiveStatusRefreshing = true;
  liveStatusRefreshPendingFlag = false;
  liveStatusClearedAt = Date.now();
  try {
    await refreshLiveStatus();
    logger.info("Jobs", "✅ 已批次觸發開台狀態更新");
  } catch (error) {
    logger.warn("Jobs", "批次開台狀態更新失敗（不影響主流程）", error);
  } finally {
    isLiveStatusRefreshing = false;
    // 刷新期間又有新變動（pending flag 被重新設起、timer 已提前返回）時
    // 重排一次，不等每分鐘 cron 或重啟才接手
    if (liveStatusRefreshPendingFlag) {
      scheduleLiveStatusRefresh();
    }
    await persistMaintenanceStateBounded();
  }
}

export function scheduleLiveStatusRefresh(): void {
  liveStatusRefreshPendingFlag = true;
  void ensureMaintenanceStateLoaded().catch((err) =>
    logger.warn("Jobs", "ensureMaintenanceStateLoaded failed in scheduleLiveStatusRefresh", err)
  );

  if (liveStatusRefreshTimer) {
    return;
  }

  void persistMaintenanceState().catch((err) =>
    logger.warn("Jobs", "persistMaintenanceState failed in scheduleLiveStatusRefresh", err)
  );

  if (!handlers) {
    warnUnregisteredOnce();
    return;
  }

  liveStatusRefreshTimer = setTimeout(() => {
    liveStatusRefreshTimer = null;
    void runWithoutRequestContext(() => flushLiveStatusRefresh()).catch((err) =>
      logger.warn("Jobs", "flushLiveStatusRefresh failed in timer callback", err)
    );
  }, LIVE_STATUS_REFRESH_DEBOUNCE_MS);

  liveStatusRefreshTimer.unref?.();
}

/**
 * 關機路徑（stopAllJobs 呼叫）：只持久化待辦狀態，不執行刷新。
 * 舊寫法無條件跑完整輪 live-status 更新（Helix+DB+WS）
 * 與 summary 刷新，和 shutdown 排水搶連線池且不受期限控管，每次部署
 * 都多打一輪並在半途被砍。待辦寫入 state，下次啟動由
 * ensureMaintenanceStateLoaded 接手（summary 集合、liveStatus pending）。
 */
export async function flushPendingFollowSyncMaintenance(): Promise<void> {
  // ZL：關機期限 10 秒，載入/persist 等待縮短（見常數註解）。
  await ensureMaintenanceStateLoaded(MAINTENANCE_STATE_SHUTDOWN_LOAD_WAIT_MS);

  if (summaryRefreshTimer) {
    clearTimeout(summaryRefreshTimer);
    summaryRefreshTimer = null;
  }

  if (liveStatusRefreshTimer) {
    clearTimeout(liveStatusRefreshTimer);
    liveStatusRefreshTimer = null;
    liveStatusRefreshPendingFlag = true;
  }

  await persistMaintenanceStateBounded(MAINTENANCE_STATE_SHUTDOWN_PERSIST_WAIT_MS);
}

// 測試用，驗證摘要刷新失敗重試與關機時進行中 id 的持久化。
export const __followSyncMaintenanceTestables = {
  flushPendingSummaryRefreshes,
  pendingSummaryRefreshViewerIds,
  inFlightSummaryRefreshViewerIds,
  hasSummaryRefreshTimer: (): boolean => summaryRefreshTimer !== null,
  hasHandlers: (): boolean => handlers !== null,
};

export function initializeFollowSyncMaintenance(): void {
  void ensureMaintenanceStateLoaded().catch((err) =>
    logger.warn(
      "Jobs",
      "ensureMaintenanceStateLoaded failed in initializeFollowSyncMaintenance",
      err
    )
  );
}
