import cron from "node-cron";
import type { ScheduledTask } from "node-cron";

import { isConnectionReady, warmupConnection } from "../db/prisma";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../utils/job-circuit-breaker";
import { recordJobRun } from "../utils/job-status";
import { logger } from "../utils/logger";
import { API_TIMEOUT_MS, withTimeout } from "../utils/timeout.utils";
import {
  CHANNEL_QUERY_BATCH_SIZE,
  CRON_JITTER_MAX_MS,
  JOB_CIRCUIT_BREAKER_NAME,
  JOB_STUCK_MS,
  MAX_UNCHANGED_CHECK_WRITES_PER_CYCLE,
  UPDATE_LIVE_STATUS_CRON,
} from "./update-live-status-config";
import {
  classifyBatchChannels,
  getAdaptiveSlowPollGroups,
  getApiBatchSize,
  getPollGroup,
  selectCheckUpdateCandidates,
} from "./update-live-status-classify";
import {
  fetchMonitoredChannelBatch,
  fetchMonitoredCounts,
  updateChannelsCheckTimeOnly,
  updateChannelsWithChanges,
} from "./update-live-status.repository";
import {
  broadcastLiveTransitions,
  invalidateCachesForBatchTransitions,
  invalidateFollowedChannelsListIfDirty,
} from "./update-live-status-broadcast";
import type {
  HelixStreamSnapshot,
  LiveStatusRunConfig,
  LiveStatusRunState,
  MonitoredChannelRow,
} from "./update-live-status.types";

// 防止重複執行的鎖
let isRunning = false;
let slowPollIndex = 0;

/**
 * 更新所有頻道的即時直播狀態
 * 頻率：每 1 分鐘由 cron 觸發（優化後執行時間大幅縮短）
 */
export function startUpdateLiveStatusJob(): ScheduledTask {
  return cron.schedule(UPDATE_LIVE_STATUS_CRON, async () => {
    if (CRON_JITTER_MAX_MS > 0) {
      const jitterMs = Math.floor(Math.random() * CRON_JITTER_MAX_MS);
      if (jitterMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, jitterMs));
      }
    }
    await updateLiveStatusFn();
  });
}

async function processLiveStatusBatch(
  batch: MonitoredChannelRow[],
  twurpleHelixService: {
    getStreamsByUserIdsStrict: (userIds: string[]) => Promise<HelixStreamSnapshot[]>;
  },
  config: LiveStatusRunConfig,
  state: LiveStatusRunState,
  cursorId: string | undefined
): Promise<void> {
  const twitchIds = batch.map((c) => c.twitchChannelId);
  try {
    // XP：觀察時間戳取請求前時刻，請求期間凍結不可把舊資料標成新觀察
    const fetchedAtMs = Date.now();
    const streams = await twurpleHelixService.getStreamsByUserIdsStrict(twitchIds);
    const streamMap = new Map(streams.map((stream) => [stream.userId, stream]));

    const classified = classifyBatchChannels(batch, streamMap, fetchedAtMs);
    state.liveCount += classified.liveCount;
    state.offlineCount += classified.offlineCount;
    if (classified.followedChannelsListDirty) {
      state.followedChannelsListDirty = true;
    }
    const { changedUpdates, liveUpdates, changedTwitchIds } = classified;

    const { candidates: checkUpdateCandidates, budgetUsed } = selectCheckUpdateCandidates(
      batch,
      config.now,
      config.adaptiveSlowPollGroups,
      config.slowPollIndex,
      state.checkUpdateBudget
    );
    state.checkUpdateBudget = Math.max(0, state.checkUpdateBudget - budgetUsed);

    // 只有 DB 寫入成功的頻道才推播 stream.online/offline。
    let succeededTwitchIds = new Set<string>();
    if (changedUpdates.length === 0 && liveUpdates.length === 0) {
      await updateChannelsCheckTimeOnly(checkUpdateCandidates, config.now, batch.length);
    } else {
      const result = await updateChannelsWithChanges(
        changedUpdates,
        liveUpdates,
        checkUpdateCandidates,
        changedTwitchIds,
        config.now
      );
      state.updateSuccessCount += result.successCount;
      state.updateFailCount += result.failCount;
      state.memorySkippedCount += result.memorySkippedCount;
      if (result.lastError !== undefined) {
        state.lastError = result.lastError;
      }
      state.totalChangedUpdates += changedUpdates.length;
      succeededTwitchIds = result.succeededTwitchIds;
    }

    if (await invalidateCachesForBatchTransitions(changedUpdates, succeededTwitchIds)) {
      // 本批（含標題/遊戲）變動已被這次清除涵蓋；後續批次有新變動會再設 dirty。
      state.followedChannelsListDirty = false;
    }

    const broadcast = broadcastLiveTransitions(changedUpdates, succeededTwitchIds);
    state.onlineChanges += broadcast.onlineChanges;
    state.offlineChanges += broadcast.offlineChanges;
  } catch (err) {
    // 查詢失敗：整批跳過，不寫狀態、不推播、不更新 lastLiveCheckAt，
    // 下次執行再查。絕對不能把查不到的頻道當成離線。
    state.skippedBatchCount++;
    state.skippedChannelCount += batch.length;
    state.lastError = err;
    logger.error("Jobs", `批次取得直播狀態失敗（cursor=${cursorId ?? "start"}），整批跳過`, err);
  }
}

function logRunSummary(state: LiveStatusRunState, processedCount: number, startTime: number): void {
  if (state.updateFailCount > 0) {
    logger.warn(
      "Jobs",
      `批次更新完成: 成功 ${state.updateSuccessCount}/${processedCount}, 失敗 ${state.updateFailCount}`
    );
  }

  const duration = Date.now() - startTime;
  const skippedNote =
    state.skippedBatchCount > 0 ? `，${state.skippedBatchCount} 批查詢失敗已跳過` : "";
  if (state.onlineChanges > 0 || state.offlineChanges > 0) {
    logger.info(
      "Jobs",
      `直播狀態更新: ${state.onlineChanges} 個上線, ${state.offlineChanges} 個下線 (${state.liveCount} 直播中, ${state.offlineCount} 離線, DB寫入: ${state.totalChangedUpdates}/${processedCount}${skippedNote}) [${duration}ms]`
    );
  } else {
    logger.debug(
      "Jobs",
      `✅ 直播狀態更新完成: 已檢查 ${processedCount} 個頻道, ${state.liveCount} 直播中, ${state.offlineCount} 離線, DB寫入: ${state.totalChangedUpdates}${skippedNote} [${duration}ms]`
    );
  }
}

export async function updateLiveStatusFn() {
  // 防止重複執行：如果上一次執行還沒完成，跳過此次執行
  if (isRunning) {
    logger.debug("Jobs", "直播狀態更新任務正在執行中，略過此次觸發");
    return;
  }

  isRunning = true;
  const startTime = Date.now();
  logger.debug("Jobs", "🔄 開始執行直播狀態更新任務...");

  // 熔斷略過在 try 外：不記成功也不記失敗（XG：重啟抑制看 startedAt，不受略過影響）
  if (shouldSkipForCircuitBreaker(JOB_CIRCUIT_BREAKER_NAME)) {
    logger.warn("Jobs", "直播狀態更新任務暫停中（circuit breaker），跳過本輪");
    isRunning = false;
    return;
  }

  // WV（ERR-2）：state/processedCount 提到 try 外，外層 catch 也能記錄。
  // WZ：state 直接以零值初始化（原 null 只在下方賦值前拋錯時出現，
  // 此時 processedCount 必為 0，catch 計算結果與零值 state 相同），
  // catch 不再需要 null 分支。
  const state: LiveStatusRunState = {
    checkUpdateBudget: MAX_UNCHANGED_CHECK_WRITES_PER_CYCLE,
    followedChannelsListDirty: false,
    updateSuccessCount: 0,
    updateFailCount: 0,
    totalChangedUpdates: 0,
    liveCount: 0,
    offlineCount: 0,
    onlineChanges: 0,
    offlineChanges: 0,
    skippedBatchCount: 0,
    skippedChannelCount: 0,
    memorySkippedCount: 0,
    lastError: undefined,
  };
  let processedCount = 0;
  // YR：看門狗 log 用的目前階段；failedCount 公式共用三處
  // （看門狗/正常結尾/catch），closure 讀當下值。
  let stage = "初始化";
  const computeFailedCount = () =>
    Math.min(processedCount, state.updateFailCount + state.skippedChannelCount);
  // YR 看門狗（熔斷略過路徑不啟動）：只記 failure 讓卡住看得見，
  // 不釋放 isRunning、不呼叫 recordJobFailure（理由見 JOB_STUCK_MS
  // 註解）。succeeded 固定 0——recordJobRun 只有 failed>0 且
  // succeeded=0 才判 failure、health 也只有 failure 才降整體；
  // processedCount 是已排入數不是已完成數，拿它推 succeeded 既
  // 高估又會變 partial。實際進度寫進 log。
  const stuckHandle = setTimeout(() => {
    logger.error(
      "Jobs",
      `直播狀態更新任務疑似卡住（已執行 ${JOB_STUCK_MS}ms，階段：${stage}，` +
        `已排入 ${processedCount} 個頻道、已寫入 ${state.updateSuccessCount} 個），` +
        "不強制釋放以免與舊輪並行寫入；先查 pg_stat_activity／pg_blocking_pids " +
        "是否等鎖（等鎖子批約 84 秒自行放棄），處理後仍不結束再重啟後端"
    );
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: 0,
      failed: computeFailedCount() + 1,
      skipped: state.memorySkippedCount,
      incomplete: true,
      error: Object.assign(new Error("update-live-status job stuck"), { code: "JOB_STUCK" }),
    });
  }, JOB_STUCK_MS);
  try {
    // 守衛要放在第一次 DB 查詢之前。以前 groupBy 已經跑完
    // 才檢查 isConnectionReady，等於 DB 明明通了還跳過本輪；且失敗時
    // 自己重試一次預熱——job 每分鐘跑一次，恢復最多約 1 分鐘，不用等
    // keep-alive 的 5 分鐘。預熱成功也會順便啟動 keep-alive。
    // YR/YZ：warmupConnection 內 ping 與 checkSessionTimeZone 都
    // 已有逾時（YZ 在 prisma.ts 源頭包 5 秒），外層 withTimeout
    // 保留作防禦（共用 warmupPromise、未來 warmup 內部新增 await
    // 未加逾時時整輪不跟著卡）。
    stage = "預熱資料庫連線";
    if (
      !isConnectionReady() &&
      !(await withTimeout(
        warmupConnection(1, 5000),
        API_TIMEOUT_MS.LONG,
        "warmupConnection timed out"
      ))
    ) {
      logger.warn("Jobs", "資料庫連線尚未就緒且預熱失敗，跳過本輪直播狀態更新");
      // WV（ERR-2）：整輪沒跑記 failure，不可停在舊 success。
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
        succeeded: 0,
        failed: 1,
        error: Object.assign(new Error("database not ready"), { code: "DB_NOT_READY" }),
      });
      return;
    }

    stage = "讀取監控計數";
    const { scannedCount, slowChannelCount } = await fetchMonitoredCounts();

    if (scannedCount === 0) {
      logger.warn("Jobs", "⚠️ 找不到受監控的頻道（isMonitored=true），請檢查頻道是否正確同步");
      // WV（ERR-2）：空清單記 0/0 success（比照 channel-stats-sync），
      // 否則新部署永遠 partial、也清不掉上一輪 failure。
      recordJobRun(JOB_CIRCUIT_BREAKER_NAME, { succeeded: 0, failed: 0 });
      return;
    }

    logger.debug("Jobs", `📊 找到 ${scannedCount} 個受監控的頻道需要檢查`);

    // 使用 twurpleHelixService 封裝好的批量查詢，它已處理 ApiClient 生命週期。
    // 注意：必須用 Strict 版——寬容版失敗時回傳空陣列，會把開播中的頻道誤寫成
    // 離線並推播下播，還會讓 stream-status 誤信新鮮快照而結束 session
    const { twurpleHelixService } = await import("../services/twitch-helix.service");

    const batchSize = getApiBatchSize(scannedCount);
    const now = new Date();

    const adaptiveSlowPollGroups = getAdaptiveSlowPollGroups(slowChannelCount);
    slowPollIndex = (slowPollIndex + 1) % adaptiveSlowPollGroups;

    const config: LiveStatusRunConfig = {
      now,
      adaptiveSlowPollGroups,
      slowPollIndex,
    };
    // 整輪累積，結束時最多失效一次 channels_list（批次轉換時另先清一次）
    let cursorId: string | undefined;

    // 分頁串流處理，避免累積全量頻道資料
    while (true) {
      stage = "讀取頻道分頁";
      const fetchedBatch = await fetchMonitoredChannelBatch(cursorId);
      if (fetchedBatch.length === 0) {
        break;
      }

      cursorId = fetchedBatch[fetchedBatch.length - 1]?.id;

      // 從未檢查過（lastLiveCheckAt IS NULL，新追蹤或重新啟用）的頻道
      // 本輪必查；以前要等輪到所屬慢速輪詢群組，5-12 分鐘才會顯示直播中。
      const channels = fetchedBatch.filter(
        (channel) =>
          channel.isLive ||
          !channel.lastLiveCheckAt ||
          getPollGroup(channel.twitchChannelId, adaptiveSlowPollGroups) === slowPollIndex
      );

      if (channels.length === 0) {
        if (fetchedBatch.length < CHANNEL_QUERY_BATCH_SIZE) {
          break;
        }
        continue;
      }

      processedCount += channels.length;

      stage = "處理頻道批次";
      for (let i = 0; i < channels.length; i += batchSize) {
        const batch = channels.slice(i, i + batchSize);
        await processLiveStatusBatch(batch, twurpleHelixService, config, state, cursorId);

        if (i + batchSize < channels.length) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }

      if (fetchedBatch.length < CHANNEL_QUERY_BATCH_SIZE) {
        break;
      }
    }

    // 以前只在「live 頻道 metadata 變動（含 viewerCount）」時每批清一次，
    // 下播反而不清。改為開播/下播/標題/遊戲變動才清，整輪只清一次。channels_list
    // 沒有 per-channel tag（一個列表含數百頻道，逐頻道打 tag 成本更高），只能清 VIEWER_CHANNELS。
    stage = "清追蹤列表快取";
    await invalidateFollowedChannelsListIfDirty(state);

    if (processedCount === 0) {
      // WV（ERR-2）：慢速輪詢未命中不記錄，否則每分鐘 0/0 success
      // 會掩蓋上一輪 failure（比照不記 circuit success）。
      logger.debug("Jobs", "本輪慢速輪詢未命中任何頻道，略過更新");
      return;
    }

    logRunSummary(state, processedCount, startTime);
    // WV（ERR-2）：succeeded 以 processed 扣掉寫入失敗/整批跳過/
    // 記憶體 break 未寫入者；記憶體跳過算 skipped 降 partial。
    const failedCount = computeFailedCount();
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: Math.max(0, processedCount - failedCount - state.memorySkippedCount),
      failed: failedCount,
      skipped: state.memorySkippedCount,
      error: state.lastError,
    });
    recordJobSuccess(JOB_CIRCUIT_BREAKER_NAME);
  } catch (error) {
    logger.error("Jobs", "直播狀態更新任務執行失敗", error);
    const failedCount = computeFailedCount();
    recordJobRun(JOB_CIRCUIT_BREAKER_NAME, {
      succeeded: Math.max(0, processedCount - failedCount - state.memorySkippedCount),
      failed: failedCount + 1,
      skipped: state.memorySkippedCount,
      error,
    });
    recordJobFailure(JOB_CIRCUIT_BREAKER_NAME, error);
    // XE：第 1 頁僅遊戲變動設 dirty、第 2 頁查詢失敗時整輪尾清除被
    // 跳過，列表舊到 TTL；失敗路徑在記錄後仍清（先記錄讓 health/
    // 熔斷狀態即時正確，清除失敗只 warn 不掩蓋原錯誤）。
    await invalidateFollowedChannelsListIfDirty(state);
  } finally {
    // YR：清看門狗（所有 return 路徑都經 finally）；確保解鎖
    clearTimeout(stuckHandle);
    isRunning = false;
  }
}
