import cron from "node-cron";
import type { ScheduledTask } from "node-cron";
import { prisma } from "../db/prisma";
import { isBackgroundDbContext, runWithBackgroundDb } from "../db/db-context";
import { readEnv } from "../config/env-schema";
import { twurpleVideoService } from "../services/twitch-video.service";
import { logger } from "../utils/logger";
import { awaitCronJitter } from "../utils/cron-task";
import { hashLogId } from "../utils/log-hash";
import { MEMORY_THRESHOLDS } from "../utils/memory-thresholds";
import { resolveHeapThresholdsMB } from "../utils/memory-monitor";
import { retryDatabaseOperation } from "../utils/db-retry";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";
import { armJobStuckWatchdog, recordJobRun } from "../utils/job-status";
import { withTimeout, API_TIMEOUT_MS } from "../utils/timeout.utils";
import { AccountType } from "../types/db-values";

/**
 * Sync Videos & Clips Job (記憶體優化版)
 * 頻率: 每 6 小時一次 ('0 0 *\/6 * * *')
 */

const BATCH_SIZE = 20;
const BATCH_DELAY_MS = 1500;
const STREAMER_DELAY_MS = 300;
const JOB_TIMEOUT_MS = 90 * 60 * 1000;
// 卡住看門狗。90 分逾時旗標只在項目間檢查，await 永不返回時
// 永遠檢查不到、isRunning 永久卡住。旗標觸發後單一實況主最壞
// (20+50) 頁 × Helix 15s 逾時 ≈ 17.5 分才走到檢查點，門檻取
// 120 分避免誤報合法收尾。
const JOB_STUCK_MS = 120 * 60 * 1000;
/**
 * 未明確設定 MEMORY_MAX_MB 時，與 memoryMonitor 共用 heap_size_limit
 * 比例的 warning 門檻（預設 80%）；固定 MB 門檻在 heap 上限不同時會失準。
 */
export function resolveSyncVideosMaxMemoryMB(): number {
  return readEnv("MEMORY_MAX_MB") !== undefined
    ? MEMORY_THRESHOLDS.MAX_MB
    : resolveHeapThresholdsMB().warningMB;
}
const MAX_MEMORY_MB = resolveSyncVideosMaxMemoryMB();
const ENTITY_QUERY_BATCH_SIZE = 200;
const CRON_JITTER_MAX_MS = readEnv("SYNC_VIDEOS_CRON_JITTER_MAX_MS");
const JOB_CIRCUIT_BREAKER_NAME = "sync-videos";
let isRunning = false;

type StreamerSyncTarget = {
  id: string;
  twitchUserId: string;
  displayName: string;
};

type FollowedChannelSyncTarget = {
  id: string;
  twitchChannelId: string;
  channelName: string;
};

async function loadStreamerBatch(cursorId?: string): Promise<StreamerSyncTarget[]> {
  // 唯讀分頁查詢在 retry 內層加逾時（TimeoutError 非 transient 不重試）
  return retryDatabaseOperation(() =>
    withTimeout(
      prisma.streamer.findMany({
        where: {
          twitchUserId: { not: "" },
          twitchTokens: {
            some: {
              ownerType: AccountType.STREAMER,
            },
          },
          ...(cursorId ? { id: { gt: cursorId } } : {}),
        },
        select: {
          id: true,
          twitchUserId: true,
          displayName: true,
        },
        orderBy: { id: "asc" },
        take: ENTITY_QUERY_BATCH_SIZE,
      }),
      API_TIMEOUT_MS.LONG,
      "sync-videos streamer batch query timed out"
    )
  );
}

/**
 * 觀眾清單除了追蹤，還會列出看過或留言過的頻道（有全時段統計列），
 * 這些頻道頁同樣顯示影片與剪輯；只同步有人追蹤的頻道，退追但仍在
 * 看的頻道內容會停在退追前。刪帳頻道（streamerId 為 null）例外：
 * 必須有人追蹤才同步，其中已匿名化者帶假 Twitch ID，查詢必定失敗。
 */
async function loadFollowedChannelBatch(cursorId?: string): Promise<FollowedChannelSyncTarget[]> {
  return retryDatabaseOperation(() =>
    withTimeout(
      prisma.channel.findMany({
        where: {
          twitchChannelId: { not: "" },
          OR: [
            { userFollows: { some: {} } },
            { streamerId: { not: null }, viewerLifetimeStats: { some: {} } },
          ],
          ...(cursorId ? { id: { gt: cursorId } } : {}),
        },
        select: {
          id: true,
          twitchChannelId: true,
          channelName: true,
        },
        orderBy: { id: "asc" },
        take: BATCH_SIZE,
      }),
      API_TIMEOUT_MS.LONG,
      "sync-videos followed channel batch query timed out"
    )
  );
}

async function shouldSkipBatch(maxMemoryMB: number, context: string): Promise<boolean> {
  const memUsage = process.memoryUsage();
  const heapUsedMB = Math.round(memUsage.heapUsed / 1024 / 1024);

  if (heapUsedMB <= maxMemoryMB) {
    return false;
  }

  logger.warn(
    "Jobs",
    `⚠️ ${context} 記憶體使用超過警戒線 (${heapUsedMB}MB > ${maxMemoryMB}MB)，嘗試釋放後再繼續`
  );

  if (global.gc) {
    global.gc();
  }

  await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));

  const retryUsage = process.memoryUsage();
  const retryHeapMB = Math.round(retryUsage.heapUsed / 1024 / 1024);

  if (retryHeapMB > maxMemoryMB) {
    logger.warn("Jobs", `⚠️ ${context} 記憶體仍偏高 (${retryHeapMB}MB)，跳過此批次`);
    return true;
  }

  return false;
}

interface SyncVideosRunState {
  totalProcessed: number;
  totalFailed: number;
  totalSkipped: number;
  viewerChannelsSynced: number;
  viewerChannelsFailed: number;
  viewerChannelsSkipped: number;
  lastError: unknown;
  isTimedOut: () => boolean;
  /** 實況主階段預算截止（總時限 60%），避免追蹤頻道階段整輪零進度 */
  streamerPhaseDeadlineMs: number;
  checkpointWriteWarned: boolean;
}

/**
 * 續跑 checkpoint。原 cursor 只在記憶體，
 * 90 分逾時後下一輪（6 小時後）從頭掃，尾段可能永遠輪不到。
 * 兩階段各一個 systemSetting key（共用 JSON 時讀取失敗後寫入會
 * 覆蓋另一階段 cursor）；存「最後處理完的 id」而非整頁最後一筆
 * （中途逾時最多重做一批，upsert 冪等）；階段完整跑完才清
 * （明確完成旗標，逾時不算跑完）；讀取失敗本輪不寫該 key、
 * 從頭跑（現行行為）。記憶體跳過的批次 cursor 照樣推進，
 * 否則會卡死在同一批。
 */
export const SYNC_VIDEOS_STREAMER_CURSOR_KEY = "sync_videos_streamer_cursor";
export const SYNC_VIDEOS_FOLLOWED_CURSOR_KEY = "sync_videos_followed_cursor";
const STREAMER_PHASE_BUDGET_RATIO = 0.6;

interface PhaseCheckpoint {
  resumeCursorId: string | undefined;
  writable: boolean;
}

async function readPhaseCheckpoint(key: string): Promise<PhaseCheckpoint> {
  try {
    const setting = await prisma.systemSetting.findUnique({
      where: { key },
      select: { value: true },
    });
    return { resumeCursorId: setting?.value || undefined, writable: true };
  } catch (error) {
    logger.warn("Jobs", `Sync Videos checkpoint 讀取失敗（${key}），本輪從頭同步且不寫入`, error);
    return { resumeCursorId: undefined, writable: false };
  }
}

async function writePhaseCheckpoint(
  state: SyncVideosRunState,
  key: string,
  checkpoint: PhaseCheckpoint,
  lastCompletedId: string | undefined,
  completed: boolean
): Promise<void> {
  if (!checkpoint.writable) {
    return;
  }
  try {
    if (completed || !lastCompletedId) {
      await prisma.systemSetting.deleteMany({ where: { key } });
    } else {
      await prisma.systemSetting.upsert({
        where: { key },
        create: { key, value: lastCompletedId },
        update: { value: lastCompletedId },
      });
    }
  } catch (error) {
    if (!state.checkpointWriteWarned) {
      state.checkpointWriteWarned = true;
      logger.warn("Jobs", `Sync Videos checkpoint 寫入失敗（${key}），下輪可能重掃`, error);
    }
  }
}

async function syncOneStreamer(streamer: StreamerSyncTarget, state: SyncVideosRunState) {
  // 影片與剪輯各自 try——影片失敗不該跳過剪輯
  // （rethrow 前是兩者都跑）；任一失敗該實況主計 failed，
  // 不再混進 totalSkipped。延遲移到 try 外，失敗時也要等，
  // 不對故障中的 API 連打。
  let streamerOk = true;
  logger.debug("Jobs", `同步: ${streamer.displayName}`);
  try {
    await twurpleVideoService.syncVideos(streamer.twitchUserId, streamer.id);
  } catch (error) {
    streamerOk = false;
    state.lastError = error;
    // displayName 屬一般登入使用者，error log 改記 hashLogId。
    logger.error("Jobs", `同步影片失敗 (streamer=${hashLogId(streamer.id)}):`, error);
  }
  try {
    await twurpleVideoService.syncClips(streamer.twitchUserId, streamer.id);
  } catch (error) {
    streamerOk = false;
    state.lastError = error;
    logger.error("Jobs", `同步剪輯失敗 (streamer=${hashLogId(streamer.id)}):`, error);
  }
  if (streamerOk) {
    state.totalProcessed++;
  } else {
    state.totalFailed++;
  }
  await new Promise((resolve) => setTimeout(resolve, STREAMER_DELAY_MS));
}

async function syncStreamerPhase(state: SyncVideosRunState): Promise<void> {
  const checkpoint = await readPhaseCheckpoint(SYNC_VIDEOS_STREAMER_CURSOR_KEY);
  let streamerCursorId = checkpoint.resumeCursorId;
  let lastCompletedId = checkpoint.resumeCursorId;
  let streamerBatchNum = 0;
  let completed = false;
  let wrapped = false;
  const phaseTimedOut = (): boolean =>
    state.isTimedOut() || Date.now() >= state.streamerPhaseDeadlineMs;

  while (true) {
    if (phaseTimedOut()) {
      logger.warn("Jobs", "Sync Videos 實況主階段已達時間預算，提前結束（下輪續跑）");
      break;
    }

    const streamerChunk = await loadStreamerBatch(streamerCursorId);
    if (streamerChunk.length === 0) {
      // 續跑 cursor 之後已無資料（或該段實況主已刪除）：同輪繞回
      // 開頭，不白等 6 小時；已繞過或本來就從頭則為完整跑完。
      if (streamerCursorId && !wrapped) {
        wrapped = true;
        streamerCursorId = undefined;
        continue;
      }
      completed = true;
      break;
    }

    let interrupted = false;
    for (let i = 0; i < streamerChunk.length; i += BATCH_SIZE) {
      if (phaseTimedOut()) {
        interrupted = true;
        break;
      }

      const batch = streamerChunk.slice(i, i + BATCH_SIZE);
      streamerBatchNum += 1;
      logger.info("Jobs", `處理第 ${streamerBatchNum} 批 (${batch.length} 個實況主)...`);

      if (await shouldSkipBatch(MAX_MEMORY_MB, "實況主同步")) {
        state.totalSkipped += batch.length;
        lastCompletedId = batch[batch.length - 1]?.id ?? lastCompletedId;
        continue;
      }

      for (const streamer of batch) {
        if (phaseTimedOut()) {
          interrupted = true;
          break;
        }
        if (!streamer.twitchUserId) {
          state.totalSkipped++;
          lastCompletedId = streamer.id;
          continue;
        }
        await syncOneStreamer(streamer, state);
        lastCompletedId = streamer.id;
      }
      await writePhaseCheckpoint(
        state,
        SYNC_VIDEOS_STREAMER_CURSOR_KEY,
        checkpoint,
        lastCompletedId,
        false
      );
      if (interrupted) {
        break;
      }

      if (i + BATCH_SIZE < streamerChunk.length) {
        logger.debug("Jobs", `批次完成，休息 ${BATCH_DELAY_MS}ms 讓系統喘息...`);
        await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
        // 不再每批無條件 global.gc（full GC 會卡住 event loop）；
        // 下一批開頭的 shouldSkipBatch 只在 heap 超過門檻時才觸發 GC。
      }
    }
    if (interrupted) {
      break;
    }

    streamerCursorId = streamerChunk[streamerChunk.length - 1]?.id;
    if (streamerChunk.length < ENTITY_QUERY_BATCH_SIZE) {
      // 最後一頁不滿且未被逾時打斷才算完整跑完
      completed = true;
      break;
    }
  }

  await writePhaseCheckpoint(
    state,
    SYNC_VIDEOS_STREAMER_CURSOR_KEY,
    checkpoint,
    lastCompletedId,
    completed
  );
}

async function syncOneFollowedChannel(
  channel: FollowedChannelSyncTarget,
  state: SyncVideosRunState
) {
  // 同實況主迴圈，影片/剪輯各自 try、失敗計
  // failed、延遲移出 try。以前 syncViewer* 吞錯，這裡永遠計成功。
  let channelOk = true;
  try {
    await twurpleVideoService.syncViewerVideos(channel.id, channel.twitchChannelId);
  } catch (error) {
    channelOk = false;
    state.lastError = error;
    logger.error("Jobs", `同步觀眾影片失敗 (${channel.channelName}):`, error);
  }
  try {
    await twurpleVideoService.syncViewerClips(channel.id, channel.twitchChannelId);
  } catch (error) {
    channelOk = false;
    state.lastError = error;
    logger.error("Jobs", `同步觀眾剪輯失敗 (${channel.channelName}):`, error);
  }
  if (channelOk) {
    state.viewerChannelsSynced++;
  } else {
    state.viewerChannelsFailed++;
  }
  await new Promise((resolve) => setTimeout(resolve, STREAMER_DELAY_MS));
}

async function syncFollowedChannelPhase(state: SyncVideosRunState): Promise<void> {
  logger.info("Jobs", "開始同步觀眾追蹤名單影片和剪輯...");

  const checkpoint = await readPhaseCheckpoint(SYNC_VIDEOS_FOLLOWED_CURSOR_KEY);
  let followedChannelCursorId = checkpoint.resumeCursorId;
  let lastCompletedId = checkpoint.resumeCursorId;
  let followedBatchNum = 0;
  let completed = false;
  let wrapped = false;

  while (true) {
    if (state.isTimedOut()) {
      logger.warn("Jobs", "Sync Videos Job 已達超時上限，提前結束觀眾內容同步（下輪續跑）");
      break;
    }

    const batch = await loadFollowedChannelBatch(followedChannelCursorId);
    if (batch.length === 0) {
      if (followedChannelCursorId && !wrapped) {
        wrapped = true;
        followedChannelCursorId = undefined;
        continue;
      }
      completed = true;
      break;
    }

    followedBatchNum += 1;
    logger.info("Jobs", `[觀眾內容] 處理第 ${followedBatchNum} 批 (${batch.length} 個 Channel)...`);

    if (await shouldSkipBatch(MAX_MEMORY_MB, "觀眾內容同步")) {
      // 跳過也要計數，整輪全跳過不可顯示完成/成功；
      // 跳過仍推進 checkpoint，避免卡死同一批。
      state.viewerChannelsSkipped += batch.length;
      lastCompletedId = batch[batch.length - 1]?.id ?? lastCompletedId;
      followedChannelCursorId = lastCompletedId;
      await writePhaseCheckpoint(
        state,
        SYNC_VIDEOS_FOLLOWED_CURSOR_KEY,
        checkpoint,
        lastCompletedId,
        false
      );
      if (batch.length < BATCH_SIZE) {
        completed = true;
        break;
      }
      continue;
    }

    let interrupted = false;
    for (const channel of batch) {
      if (state.isTimedOut()) {
        interrupted = true;
        break;
      }
      if (channel.twitchChannelId) {
        await syncOneFollowedChannel(channel, state);
      }
      lastCompletedId = channel.id;
    }
    followedChannelCursorId = lastCompletedId;
    await writePhaseCheckpoint(
      state,
      SYNC_VIDEOS_FOLLOWED_CURSOR_KEY,
      checkpoint,
      lastCompletedId,
      false
    );
    if (interrupted) {
      break;
    }

    if (batch.length === BATCH_SIZE) {
      logger.debug("Jobs", `[觀眾內容] 批次完成，休息 ${BATCH_DELAY_MS}ms...`);
      await new Promise((resolve) => setTimeout(resolve, BATCH_DELAY_MS));
      // 同上，GC 只交給 shouldSkipBatch 在超門檻時觸發。
    }

    if (batch.length < BATCH_SIZE) {
      completed = true;
      break;
    }
  }

  await writePhaseCheckpoint(
    state,
    SYNC_VIDEOS_FOLLOWED_CURSOR_KEY,
    checkpoint,
    lastCompletedId,
    completed
  );
}

async function runSyncVideosJob(): Promise<void> {
  // 批次 job 走 job 連線池
  if (!isBackgroundDbContext()) {
    return runWithBackgroundDb(() => runSyncVideosJob());
  }
  if (isRunning) {
    logger.warn("Jobs", "Sync Videos Job 正在執行中，跳過此次排程");
    return;
  }

  isRunning = true;

  await awaitCronJitter(CRON_JITTER_MAX_MS);
  logger.info("Jobs", "開始執行 Sync Videos Job (記憶體優化版)...");

  if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
    logger.warn("Jobs", "Sync Videos Job 暫停中（circuit breaker），跳過本輪");
    isRunning = false;
    return;
  }

  const startTime = Date.now();
  // 拆分：計數 state 在 try 外建立、就地修改；phase 中途拋錯時
  // 已成功數量保留，partial 不會誤判 failure。
  let timeoutTriggered = false;
  const state: SyncVideosRunState = {
    totalProcessed: 0,
    totalFailed: 0,
    totalSkipped: 0,
    viewerChannelsSynced: 0,
    viewerChannelsFailed: 0,
    viewerChannelsSkipped: 0,
    lastError: undefined,
    isTimedOut: () => timeoutTriggered,
    streamerPhaseDeadlineMs: startTime + JOB_TIMEOUT_MS * STREAMER_PHASE_BUDGET_RATIO,
    checkpointWriteWarned: false,
  };
  const timeoutHandle = setTimeout(() => {
    timeoutTriggered = true;
  }, JOB_TIMEOUT_MS);
  // 卡住看門狗（熔斷略過路徑在上方已 return、不啟動）
  const disarmWatchdog = armJobStuckWatchdog(JOB_CIRCUIT_BREAKER_NAME, JOB_STUCK_MS);

  try {
    await syncStreamerPhase(state);
    await syncFollowedChannelPhase(state);

    const duration = Math.round((Date.now() - startTime) / 1000);
    const finalMemMB = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);

    const failedTotal = state.totalFailed + state.viewerChannelsFailed;
    const skippedTotal = state.totalSkipped + state.viewerChannelsSkipped;
    const summary =
      `Sync Videos Job 完成: 實況主 ${state.totalProcessed}, 失敗 ${state.totalFailed}, 跳過 ${state.totalSkipped}, ` +
      `觀眾 Channel ${state.viewerChannelsSynced}, 失敗 ${state.viewerChannelsFailed}, ` +
      `跳過 ${state.viewerChannelsSkipped}, 耗時 ${duration}s, 記憶體 ${finalMemMB}MB` +
      (timeoutTriggered ? "（逾時提前結束）" : "");
    if (failedTotal > 0 || skippedTotal > 0 || timeoutTriggered) {
      logger.warn("Jobs", summary);
    } else {
      logger.info("Jobs", summary);
    }
    // 業務成敗記 job-status 供 health detailed 顯示；
    // 熔斷器只代表 transient DB 連線（recordJobFailure 內部過濾），
    // 呼叫方式維持不變，不拿業務失敗去餵它。
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: state.totalProcessed + state.viewerChannelsSynced,
      failed: failedTotal,
      skipped: skippedTotal,
      incomplete: timeoutTriggered,
      error: state.lastError,
    });
    recordJobSuccess(JOB_CIRCUIT_BREAKER_NAME);
  } catch (error) {
    logger.error("Jobs", "Sync Videos Job 執行失敗", error);
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: state.totalProcessed + state.viewerChannelsSynced,
      // 外層失敗本身算一筆；已有成功項目時整輪判 partial，全無成功判 failure
      failed: state.totalFailed + state.viewerChannelsFailed + 1,
      skipped: state.totalSkipped + state.viewerChannelsSkipped,
      incomplete: timeoutTriggered,
      error,
    });
    recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
  } finally {
    clearTimeout(timeoutHandle);
    disarmWatchdog();
    isRunning = false;
  }
}

export function startSyncVideosJob(): ScheduledTask {
  return cron.schedule("0 0 */6 * * *", () => runSyncVideosJob());
}
