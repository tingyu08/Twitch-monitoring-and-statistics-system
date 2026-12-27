/**
 * Job Scheduler - 統一管理所有定時任務
 */

import cron from "node-cron";
import { readEnv } from "../config/env-schema";
import type { ScheduledTask } from "node-cron";
import { startMessageAggregationJob } from "./aggregate-daily-messages.job";
import { updateLifetimeStatsJob } from "./update-lifetime-stats.job";
import { dataRetentionJob } from "./data-retention.job";
import { streamStatusJob } from "./stream-status.job";
import { channelStatsSyncJob } from "./channel-stats-sync.job";
import { syncUserFollowsJob } from "./sync-user-follows.job";
import {
  flushPendingFollowSyncMaintenance,
  initializeFollowSyncMaintenance,
} from "../services/summary-refresh-queue.service";
import { validateTokensJob } from "./validate-tokens.job";
import { startSyncVideosJob } from "./sync-videos.job";
import { startSyncSubscriptionsJob } from "./sync-subscriptions.job";
import { startUpdateLiveStatusJob } from "./update-live-status.job";
import { startCleanupExtensionHeartbeatDedupJob } from "./cleanup-extension-heartbeat-dedup.job";
import { startWatchTimeReconciliationJob } from "./watch-time-reconciliation.job";
import { autoJoinLiveChannelsJob } from "./auto-join-live-channels.job";
import { startAlertEvaluation, stopAlertEvaluation } from "./alert-evaluation.job";
import { logger } from "../utils/logger";
import { stopCronTask } from "../utils/cron-task";
import { MEMORY_THRESHOLDS } from "../utils/memory-thresholds";
import { markStartupFailure, markStartupSuccess } from "../utils/startup-state";

const CHANNEL_STATS_START_RETRY_MS = 5 * 60 * 1000;
const CHANNEL_STATS_MAX_DELAYED_START_ATTEMPTS = 6;
const startupTimeoutHandles = new Set<NodeJS.Timeout>();
const scheduledTasks: ScheduledTask[] = [];

/**
 * 所有 job 的 task 都收集進 registry，stopAllJobs 才停得掉。
 * 以前 class 型 start 丟棄 handle、模組層級 cron.schedule 在 import 時就啟動，
 * 分階段延遲啟動對後者無效，關機時也停不掉。
 */
function registerTask(task: ScheduledTask | null | undefined): void {
  if (task && !scheduledTasks.includes(task)) {
    scheduledTasks.push(task);
  }
}

function scheduleJobTimeout(callback: () => void, delayMs: number): NodeJS.Timeout {
  const handle = setTimeout(() => {
    startupTimeoutHandles.delete(handle);
    callback();
  }, delayMs);
  startupTimeoutHandles.add(handle);
  return handle;
}

function startChannelStatsSyncWithMemoryGuard(attempt: number = 1): void {
  const heapUsedMB = process.memoryUsage().heapUsed / 1024 / 1024;
  const canStartNow = !global.gc || heapUsedMB < MEMORY_THRESHOLDS.CRITICAL_MB;

  if (canStartNow || attempt >= CHANNEL_STATS_MAX_DELAYED_START_ATTEMPTS) {
    if (!canStartNow) {
      logger.warn(
        "Jobs",
        `記憶體持續偏高 (${heapUsedMB.toFixed(1)}MB)，已達延遲上限，強制啟動 Channel Stats Sync Job`
      );
    }
    registerTask(channelStatsSyncJob.start());
    return;
  }

  logger.warn(
    "Jobs",
    `記憶體偏高 (${heapUsedMB.toFixed(1)}MB)，第 ${attempt}/${CHANNEL_STATS_MAX_DELAYED_START_ATTEMPTS} 次延遲啟動 Channel Stats Sync Job`
  );

  scheduleJobTimeout(() => {
    startChannelStatsSyncWithMemoryGuard(attempt + 1);
  }, CHANNEL_STATS_START_RETRY_MS);
}

/**
 * 啟動所有定時任務
 */
/**
 * cron 單實例宣告：多數 job 只靠程序內 isRunning 旗標
 * 防重入，沒有跨實例 leader lock。後端只能跑單一實例；要水平擴充前
 * 必須先為 cron 加 leader lock（聊天監聽的分散式鎖不涵蓋 cron）。
 * 宣告多實例（BACKEND_INSTANCE_COUNT > 1）時明確拒絕啟動 cron
 * （回傳 false、不排任何排程），不再只印 log 照常啟動——重複執行
 * 快照/聚合/清理的傷害大於停擺，且 health 會 degraded 可見。
 * 例外：auto-join-live-channels 不經 startAllJobs 啟動，由
 * server.ts 在 Twitch 初始化後呼叫 startAutoJoinLiveChannelsJob，
 * 維護各程序自己的監聽（分散式模式有鎖協調），不在拒絕範圍；
 * 告警評估在 startAllJobs 開頭、拒絕判斷之前啟動，多實例
 * 宣告時也照跑（正是需要告警的時候）。
 * 本守衛只靠宣告：沒宣告的第二個實例偵測不到，部署仍須只跑一個。
 * ENABLE_DISTRIBUTED_MODE 單獨開啟維持 warn（誤開的單實例不該
 * 失去全部 cron）；count=0 視同 1（提高 schema 下限會讓已設 0 的
 * 環境啟動失敗）。
 */
function shouldRefuseCronForMultiInstance(): boolean {
  const declared = readEnv("BACKEND_INSTANCE_COUNT");
  const refuse = declared > 1;
  if (refuse) {
    logger.error(
      "Jobs",
      `BACKEND_INSTANCE_COUNT=${declared}：cron job 無跨實例 leader lock，` +
        "拒絕啟動定時任務（API 照常服務，health 將顯示 degraded）。" +
        "後端目前僅支援單實例部署；改回單實例並宣告 BACKEND_INSTANCE_COUNT=1 後重啟。"
    );
  }
  if (readEnv("ENABLE_DISTRIBUTED_MODE")) {
    logger.warn(
      "Jobs",
      "ENABLE_DISTRIBUTED_MODE=true 只協調聊天監聽，不涵蓋 cron；" +
        "實際多實例時須宣告 BACKEND_INSTANCE_COUNT，屆時 cron 會被拒絕啟動" +
        "（沒有「只讓一個實例跑 cron」的開關）。"
    );
  }
  return refuse;
}

/**
 * cron 表達式預檢。階段 2/3 的 job 在 setTimeout（5/10 分鐘）裡註冊，
 * 非法表達式要到那時才 throw，遠超過部署觀察期；startAllJobs 開頭先驗
 * 使用者實際設的值（未設用各 job 內建預設、已知合法），非法聚合 throw。
 * 清單靜態列出（防退化測試禁止動態 key 讀取），新增 cron env
 * 必須同步加進來。cron 字串已收進 env-schema 統一
 * readEnv 讀法（語法仍由此處預檢，schema 只 import zod 驗不了）；
 * 空/純空白視同未設用各 job 預設（不擋啟動，與其他欄位一致），
 * 預檢與使用端同走 readEnv、語意一致。
 */
function validateCronExpressions(): void {
  const configured: Array<[string, string | undefined]> = [
    ["AGGREGATE_DAILY_MESSAGES_CRON", readEnv("AGGREGATE_DAILY_MESSAGES_CRON")],
    ["CHECK_LIVE_CRON", readEnv("CHECK_LIVE_CRON")],
    ["CHANNEL_STATS_CRON", readEnv("CHANNEL_STATS_CRON")],
    ["CLEANUP_HEARTBEAT_DEDUP_CRON", readEnv("CLEANUP_HEARTBEAT_DEDUP_CRON")],
    ["DATA_RETENTION_CRON_EXPRESSION", readEnv("DATA_RETENTION_CRON_EXPRESSION")],
    ["STREAM_STATUS_CRON", readEnv("STREAM_STATUS_CRON")],
    ["SYNC_SUBSCRIPTIONS_CRON", readEnv("SYNC_SUBSCRIPTIONS_CRON")],
    ["SYNC_FOLLOWS_CRON", readEnv("SYNC_FOLLOWS_CRON")],
    ["UPDATE_LIVE_STATUS_CRON", readEnv("UPDATE_LIVE_STATUS_CRON")],
    ["WATCH_TIME_RECONCILIATION_CRON", readEnv("WATCH_TIME_RECONCILIATION_CRON")],
  ];
  const invalid = configured
    .filter(([, value]) => value !== undefined && !cron.validate(value))
    .map(([name]) => name);
  if (invalid.length > 0) {
    throw new Error(`[backend/env] cron 表達式無效，請修正後重新啟動：${invalid.join(", ")}`);
  }
}

/** 回傳是否已排程 cron；多實例宣告拒絕時回 false。 */
export function startAllJobs(): boolean {
  validateCronExpressions();
  // 告警評估在多實例拒絕 cron 之前啟動（預設開，多實例正是
  // 需要告警的時候）；webhook URL 已在 env-schema 驗證 https。
  startAlertEvaluation();
  if (shouldRefuseCronForMultiInstance()) {
    // 不 throw：production 在啟動 60 秒後 timer 裡跑，throw 會變
    // uncaughtException exit 1 且部署健康檢查已過；改記 startup
    // failure 讓 health degraded（仍回 200、不觸發部署回滾）。
    // initializeFollowSyncMaintenance 照常：登入仍會觸發該佇列，
    // 跳過初始化只延後恢復待辦、沒有停用效果，其 Redis 合併本來
    // 就考慮多實例。
    initializeFollowSyncMaintenance();
    markStartupFailure("cronJobs");
    return false;
  }
  markStartupSuccess("cronJobs");
  logger.info("Jobs", "正在啟動定時任務（分階段啟動以降低記憶體壓力）...");
  initializeFollowSyncMaintenance();

  // === 階段 1: 立即啟動核心任務 ===

  // Story 3.3: 開播狀態輪詢任務（核心功能）
  registerTask(streamStatusJob.start());

  // 優化: 即時直播狀態更新任務（核心功能）
  registerTask(startUpdateLiveStatusJob());

  // Token 驗證任務 - 每天凌晨 4 點（台北時間）執行（低流量時段）
  // 程序 TZ=UTC，須明示 timezone，否則實際是中午 12 點
  const tokenValidationTask = cron.schedule(
    "0 4 * * *",
    async () => {
      logger.info("Jobs", "開始執行 Token 驗證任務...");
      try {
        const result = await validateTokensJob();
        // job 自行吞錯不 throw，success=false（partial/failure）
        // 不可記成完成；stats 照記供判讀。
        if (result.success) {
          logger.info("Jobs", `Token 驗證完成：${result.stats.valid}/${result.stats.total} 個有效`);
        } else {
          logger.warn(
            "Jobs",
            `Token 驗證未完整完成：${result.stats.valid}/${result.stats.total} 個有效`
          );
        }
      } catch (error) {
        logger.error("Jobs", "Token 驗證失敗", error);
      }
    },
    { timezone: "Asia/Taipei" }
  );
  registerTask(tokenValidationTask);

  // === 階段 2: 延遲 5 分鐘後啟動次要任務 ===
  scheduleJobTimeout(
    () => {
      logger.info("Jobs", "開始啟動次要任務...");

      // 訊息聚合任務
      registerTask(startMessageAggregationJob());

      // 全時段統計聚合任務
      registerTask(updateLifetimeStatsJob());

      // Story 3.3: 頻道統計同步任務 (耗資源)
      startChannelStatsSyncWithMemoryGuard();
    },
    5 * 60 * 1000
  ); // 延長到 5 分鐘

  // === 階段 3: 延遲 10 分鐘後啟動低優先級任務 ===
  scheduleJobTimeout(
    () => {
      logger.info("Jobs", "開始啟動低優先級任務...");

      // Story 2.5: 資料保留與刪除任務
      registerTask(dataRetentionJob.start());

      // Story 3.6: 使用者追蹤同步任務
      registerTask(syncUserFollowsJob.start());

      // Story 6.4: VOD 與剪輯同步任務
      registerTask(startSyncVideosJob());

      // Epic 4: 訂閱快照同步任務
      registerTask(startSyncSubscriptionsJob());

      // 清理 heartbeat dedup 舊資料
      registerTask(startCleanupExtensionHeartbeatDedupJob());

      // 觀看時數每日唯讀對帳（只 log 不改資料）
      registerTask(startWatchTimeReconciliationJob());
    },
    10 * 60 * 1000
  ); // 延長到 10 分鐘

  logger.info("Jobs", "核心定時任務已啟動（其他任務將在背景分階段啟動）");
  return true;
}

/**
 * auto-join 啟動入口。由 server.ts 在 unified-twitch 初始化完成後
 * 呼叫（jobs 不得被 services import，啟動編排在組合根）；task 有
 * 登記進 scheduledTasks，stopAllJobs 另外呼叫 stop() 清 job 自己
 * 的 handle。
 */
export function startAutoJoinLiveChannelsJob(): void {
  registerTask(autoJoinLiveChannelsJob.start());
}

/**
 * 停止所有定時任務（用於優雅關閉）
 */
export function stopAllJobs(): void {
  logger.info("Jobs", "正在停止所有定時任務...");
  stopAlertEvaluation();

  for (const task of scheduledTasks) {
    stopCronTask(task);
  }
  scheduledTasks.length = 0;

  // auto-join 不經 startAllJobs 啟動、task 有登記；另外 stop() 清
  // job 自己的 handle（scheduledTasks 只停 cron task 本身）
  autoJoinLiveChannelsJob.stop();

  for (const timeoutHandle of startupTimeoutHandles) {
    clearTimeout(timeoutHandle);
  }
  startupTimeoutHandles.clear();

  void flushPendingFollowSyncMaintenance().catch((error) => {
    logger.warn("Jobs", "停止時刷新 follow-sync 維護任務失敗", error);
  });
}
