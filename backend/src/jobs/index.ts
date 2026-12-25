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
import { logger } from "../utils/logger";
import { stopCronTask } from "../utils/cron-task";
import { MEMORY_THRESHOLDS } from "../utils/memory-thresholds";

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
 * cron 單實例宣告：多數 job 只靠程序內 isRunning 旗標防重入，
 * 沒有跨實例 leader lock。後端只能跑單一實例；要水平擴充前
 * 必須先為 cron 加 leader lock（聊天監聽的分散式鎖不涵蓋 cron）。
 * 啟動時檢查宣告的實例數與分散式模式，設定矛盾就大聲警告。
 */
function warnIfMultiInstanceCron(): void {
  const declared = readEnv("BACKEND_INSTANCE_COUNT");
  if (declared > 1) {
    logger.error(
      "Jobs",
      `BACKEND_INSTANCE_COUNT=${declared}：cron job 無跨實例 leader lock，` +
        "多實例會重複執行排程。後端目前僅支援單實例部署。"
    );
  }
  if (readEnv("ENABLE_DISTRIBUTED_MODE")) {
    logger.warn(
      "Jobs",
      "ENABLE_DISTRIBUTED_MODE=true 只協調聊天監聽，不涵蓋 cron；" +
        "多實例時只能有一個實例啟動定時任務。"
    );
  }
}

/**
 * WM：cron 表達式預檢。階段 2/3 的 job 在 setTimeout（5/10 分鐘）裡註冊，
 * 非法表達式要到那時才 throw，遠超過部署觀察期；startAllJobs 開頭先驗
 * 使用者實際設的值（未設用各 job 內建預設、已知合法），非法聚合 throw。
 * 清單靜態列出（防退化測試禁止動態 key 讀取），新增 cron env
 * 必須同步加進來。cron 字串本身不進 env-schema（只 import zod 的設計，
 * XX 辯論維持此決策：純字串欄位驗不了 cron 語法，只會誤導）。
 * XX：純空白值也要擋——使用端 `|| 預設` 的讀法對空白取到
 * 空白字串，cron.schedule 會在階段 2/3（啟動後 5/10 分鐘）才 throw，
 * 超出部署觀察期；預檢與使用端語意一致，只跳過未設/空字串。
 */
function validateCronExpressions(): void {
  const configured: Array<[string, string | undefined]> = [
    ["AGGREGATE_DAILY_MESSAGES_CRON", process.env.AGGREGATE_DAILY_MESSAGES_CRON],
    ["CHECK_LIVE_CRON", process.env.CHECK_LIVE_CRON],
    ["CHANNEL_STATS_CRON", process.env.CHANNEL_STATS_CRON],
    ["CLEANUP_HEARTBEAT_DEDUP_CRON", process.env.CLEANUP_HEARTBEAT_DEDUP_CRON],
    ["DATA_RETENTION_CRON_EXPRESSION", process.env.DATA_RETENTION_CRON_EXPRESSION],
    ["STREAM_STATUS_CRON", process.env.STREAM_STATUS_CRON],
    ["SYNC_SUBSCRIPTIONS_CRON", process.env.SYNC_SUBSCRIPTIONS_CRON],
    ["SYNC_FOLLOWS_CRON", process.env.SYNC_FOLLOWS_CRON],
    ["UPDATE_LIVE_STATUS_CRON", process.env.UPDATE_LIVE_STATUS_CRON],
    ["WATCH_TIME_RECONCILIATION_CRON", process.env.WATCH_TIME_RECONCILIATION_CRON],
  ];
  const invalid = configured
    .filter(([, value]) => value !== undefined && value !== "" && !cron.validate(value))
    .map(([name]) => name);
  if (invalid.length > 0) {
    throw new Error(`[backend/env] cron 表達式無效，請修正後重新啟動：${invalid.join(", ")}`);
  }
}

export function startAllJobs(): void {
  validateCronExpressions();
  warnIfMultiInstanceCron();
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
        // AAO：job 自行吞錯不 throw，success=false（partial/failure）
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
}

/**
 * 停止所有定時任務（用於優雅關閉）
 */
export function stopAllJobs(): void {
  logger.info("Jobs", "正在停止所有定時任務...");

  for (const task of scheduledTasks) {
    stopCronTask(task);
  }
  scheduledTasks.length = 0;

  // auto-join 由 unified-twitch.service 啟動，不在 registry 裡，另外停
  autoJoinLiveChannelsJob.stop();

  for (const timeoutHandle of startupTimeoutHandles) {
    clearTimeout(timeoutHandle);
  }
  startupTimeoutHandles.clear();

  void flushPendingFollowSyncMaintenance().catch((error) => {
    logger.warn("Jobs", "停止時刷新 follow-sync 維護任務失敗", error);
  });
}
