/**
 * Data Retention Job
 * 執行分級保留政策與過期刪除
 *
 * Story 2.5: 觀眾隱私與授權控制
 */

import { Prisma } from "@prisma/client";
import { z } from "zod";

import { parseRawRows } from "../db/raw-rows";
import cron from "node-cron";
import type { ScheduledTask } from "node-cron";

import { accountDeletionService } from "../services/account-deletion.service";
import { dataExportService } from "../services/data-export.service";
import { prisma } from "../db/prisma";
import { isBackgroundDbContext, runWithBackgroundDb } from "../db/db-context";
import { logger } from "../utils/logger";
import { stopCronTask } from "../utils/cron-task";
import { runWithWriteGuard } from "../utils/job-write-guard";
import { buildStreamMetricDownsampleSql } from "./stream-metric-retention";
import { deleteExpiredRefreshTokenFamilies } from "../services/refresh-token-family.service";
import {
  anonymizeDeletedChannels,
  cleanupCheerIdentityRetention,
  cleanupPrivacyAuditIpRetention,
  purgeOrphanChannels,
} from "../services/retention-cleanup.service";
import { RAW_MESSAGE_RETENTION_DAYS, WriteGuardKeys } from "../constants";
import { readEnv } from "../config/env-schema";
import { armJobStuckWatchdog, DAILY_JOB_STUCK_MS, recordJobRun } from "../utils/job-status";

const JOB_STATUS_NAME = "data-retention";

const DAY_MS = 24 * 60 * 60 * 1000;

// 以下三個為寬鬆欄位（非法退預設、啟動時警告），
// 預設值集中宣告於 config/env-schema.ts。

// 台北時間每日凌晨 3 點執行。程序 TZ=UTC，
// 自訂 DATA_RETENTION_CRON_EXPRESSION 亦以 Asia/Taipei 解讀
// （部署前確認 VPS 未以 UTC 語意自訂此值）。
const DATA_RETENTION_CRON = readEnv("DATA_RETENTION_CRON_EXPRESSION") ?? "0 3 * * *";
const DATA_RETENTION_MESSAGE_DELETE_BATCH_SIZE = readEnv(
  "DATA_RETENTION_MESSAGE_DELETE_BATCH_SIZE"
);
// stream_metrics 保留 10 分鐘原始採樣的天數，更舊的合併為每場每小時一筆
const STREAM_METRIC_RAW_RETENTION_DAYS = readEnv("STREAM_METRIC_RAW_RETENTION_DAYS");
// 每批合併的「場次 × 小時」區段數
const STREAM_METRIC_DOWNSAMPLE_BATCH_SIZE = readEnv("STREAM_METRIC_DOWNSAMPLE_BATCH_SIZE");
// 降採樣水印（ISO 字串，整點）；此時間之前的 stream_metrics 都已合併完
export const STREAM_METRIC_DOWNSAMPLE_WATERMARK_KEY = "stream_metrics_downsampled_before";
const HOUR_MS = 60 * 60 * 1000;

function floorToHour(value: Date): Date {
  return new Date(Math.floor(value.getTime() / HOUR_MS) * HOUR_MS);
}

export class DataRetentionJob {
  private isRunning = false;
  private readonly MESSAGE_DELETE_BATCH_SIZE = DATA_RETENTION_MESSAGE_DELETE_BATCH_SIZE;
  private readonly BATCH_DELAY_MS = 200;

  /**
   * 原本每天、每批都對「截止日前的全部歷史」GROUP BY，成本隨表
   * 無限成長，且批次間重複掃同一批已合併的列。改成水印增量：
   * - system_settings 記「此時間之前都已降採樣完」（整點），每次只處理
   *   [水印, 截止整點)，切成一天一個視窗，配合 timestamp 索引只掃視窗內的列。
   * - 視窗內所有批次跑完才推進水印；中途失敗下次從同一視窗重跑（SQL 冪等）。
   * - 第一次執行（沒有水印）從最舊一筆開始，既有積壓與停機期間的積壓都會補完，
   *   不會因為固定下界視窗而漏掉。
   * - 截止點往下取整點：原本截止落在小時中間，該小時會被拆成兩次合併、
   *   第二次把「已合併的平均」和原始列再平均，權重失真。
   */
  private async batchDownsampleStreamMetrics(
    before: Date
  ): Promise<{ merged: number; hasRemaining: boolean }> {
    const end = floorToHour(before);
    let from = await this.readDownsampleWatermark();
    if (!from) {
      const oldest = await prisma.streamMetric.findFirst({
        orderBy: { timestamp: "asc" },
        select: { timestamp: true },
      });
      if (!oldest) {
        // 表是空的：直接記下水印，之後不必再查最舊一筆
        await this.writeDownsampleWatermark(end);
        return { merged: 0, hasRemaining: false };
      }
      from = floorToHour(oldest.timestamp);
    }

    let totalMerged = 0;

    while (from.getTime() < end.getTime()) {
      const to: Date = new Date(Math.min(from.getTime() + DAY_MS, end.getTime()));
      const windowStart = from;

      while (true) {
        const merged = await runWithWriteGuard(
          WriteGuardKeys.DATA_RETENTION_DOWNSAMPLE_METRICS,
          () =>
            prisma.$executeRaw(
              buildStreamMetricDownsampleSql(windowStart, to, STREAM_METRIC_DOWNSAMPLE_BATCH_SIZE)
            ),
          { bulkDelete: true }
        );

        totalMerged += merged;

        if (merged < STREAM_METRIC_DOWNSAMPLE_BATCH_SIZE) {
          break;
        }

        await new Promise((resolve) => setTimeout(resolve, this.BATCH_DELAY_MS));
      }

      // 多實例並行同視窗時，落敗者批次刪到 0 列會
      // 提早 break；推進水印前確認視窗內已無多列區段，否則勝者崩潰
      // 後剩餘區段因水印越過永不降採樣。仍有剩餘就停在本視窗，
      // 下輪重跑（SQL 冪等）。
      const remaining = parseRawRows(
        "stream-metric-downsample-remaining",
        z.object({ remaining: z.boolean() }),
        await prisma.$queryRaw(Prisma.sql`
        SELECT EXISTS (
          SELECT 1 FROM stream_metrics
          WHERE "timestamp" >= ${windowStart} AND "timestamp" < ${to}
          GROUP BY "streamSessionId", date_trunc('hour', "timestamp")
          HAVING count(*) > 1
        ) AS remaining
      `)
      );
      if (remaining[0]?.remaining) {
        logger.warn(
          "DataRetention",
          "stream_metrics 降採樣視窗仍有未合併區段（可能他實例處理中），水印不推進"
        );
        // 沒做完正常返回也要讓 job-status 看見 incomplete。
        return { merged: totalMerged, hasRemaining: true };
      }

      await this.writeDownsampleWatermark(to);
      from = to;
    }

    return { merged: totalMerged, hasRemaining: false };
  }

  private async readDownsampleWatermark(): Promise<Date | null> {
    const setting = await prisma.systemSetting.findUnique({
      where: { key: STREAM_METRIC_DOWNSAMPLE_WATERMARK_KEY },
      select: { value: true },
    });
    const parsed = setting ? new Date(setting.value) : null;
    return parsed && !Number.isNaN(parsed.getTime()) ? floorToHour(parsed) : null;
  }

  private async writeDownsampleWatermark(value: Date): Promise<void> {
    await prisma.systemSetting.upsert({
      where: { key: STREAM_METRIC_DOWNSAMPLE_WATERMARK_KEY },
      create: { key: STREAM_METRIC_DOWNSAMPLE_WATERMARK_KEY, value: value.toISOString() },
      update: { value: value.toISOString() },
    });
  }

  private async batchDeleteViewerMessages(before: Date): Promise<number> {
    let totalDeleted = 0;

    while (true) {
      const deleted = await runWithWriteGuard(
        WriteGuardKeys.DATA_RETENTION_DELETE,
        () =>
          prisma.$executeRaw(
            Prisma.sql`
            DELETE FROM viewer_channel_messages
            WHERE id IN (
              SELECT id FROM viewer_channel_messages
              WHERE timestamp < ${before}
              ORDER BY timestamp ASC
              LIMIT ${this.MESSAGE_DELETE_BATCH_SIZE}
            )
          `
          ),
        { bulkDelete: true }
      );

      if (deleted === 0) {
        break;
      }

      totalDeleted += deleted;

      if (deleted < this.MESSAGE_DELETE_BATCH_SIZE) {
        break;
      }

      await new Promise((resolve) => setTimeout(resolve, this.BATCH_DELAY_MS));
    }

    return totalDeleted;
  }

  /**
   * 啟動 Cron Job
   */
  private scheduledTask: ScheduledTask | null = null;

  /** 停止排程（優雅關機用）；不等待執行中的那一輪。 */
  stop(): void {
    stopCronTask(this.scheduledTask);
    this.scheduledTask = null;
  }

  start(): ScheduledTask {
    if (this.scheduledTask) {
      return this.scheduledTask;
    }
    logger.info(
      "DataRetention",
      `Job 已排程: ${DATA_RETENTION_CRON} Asia/Taipei (messageDeleteBatchSize=${this.MESSAGE_DELETE_BATCH_SIZE})`
    );

    this.scheduledTask = cron.schedule(
      DATA_RETENTION_CRON,
      async () => {
        await this.execute();
      },
      { timezone: "Asia/Taipei" }
    );

    // 啟動時先清一次逾時的匯出暫存目錄（上次 process 在匯出
    // 途中被 kill 留下的明文個資），不必等到每日排程；方法本身不丟錯。
    void dataExportService.sweepStaleExportTempDirs().catch((error: unknown) => {
      logger.error("DataRetention", "啟動時清理匯出暫存目錄失敗", error);
    });
    return this.scheduledTask;
  }

  /**
   * 執行資料保留任務
   */
  async execute(): Promise<void> {
    // 批次 job 走 job 連線池
    if (!isBackgroundDbContext()) {
      return runWithBackgroundDb(() => this.execute());
    }
    if (this.isRunning) {
      logger.warn("DataRetention", "Job 正在執行中，跳過...");
      return;
    }

    this.isRunning = true;
    logger.info("DataRetention", "開始執行資料保留任務...");

    // 各步驟各自 try/catch，前一步失敗（例如帳號刪除拋錯）
    // 不再跳過後面的清除與降採樣；最後依失敗步驟總結，有失敗記 error。
    const failedSteps: string[] = [];
    let stepCount = 0;
    // 帳號刪除 inner failed>0 讓該步驟算失敗一步（不混
    // 筆數單位）；降採樣有剩餘算 incomplete。
    let accountDeletionFailed = false;
    // 匯出清檔失敗比照帳號刪除，計入 partial 失敗一步。
    let exportCleanupFailed = false;
    let downsampleIncomplete = false;
    let lastError: unknown;
    let stage = "初始化";
    const runStep = async (name: string, step: () => Promise<void>): Promise<void> => {
      stage = name;
      stepCount++;
      try {
        await step();
      } catch (error) {
        failedSteps.push(name);
        lastError = error;
        logger.error("DataRetention", `步驟「${name}」失敗:`, error);
      }
    };

    // 卡住看門狗（各步驟含寫入不包逾時，卡住交看門狗；stage
    // 記目前步驟供 log 定位）
    const disarmWatchdog = armJobStuckWatchdog(JOB_STATUS_NAME, DAILY_JOB_STUCK_MS, () => stage);
    try {
      // 執行到期的帳號刪除請求
      await runStep("帳號刪除", async () => {
        logger.info("DataRetention", "檢查到期的刪除請求...");
        const deletionResult = await accountDeletionService.executeExpiredDeletions();
        if (deletionResult.failed > 0) {
          accountDeletionFailed = true;
          lastError ??= Object.assign(new Error("account deletion partially failed"), {
            code: "ACCOUNT_DELETION_FAILED",
          });
        }
        logger.info(
          "DataRetention",
          `處理了 ${deletionResult.processed} 個刪除請求 (成功: ${deletionResult.success}, 失敗: ${deletionResult.failed})`
        );
      });

      // 清理過期的匯出檔案
      await runStep("匯出檔案清理", async () => {
        logger.info("DataRetention", "清理過期的匯出檔案...");
        const { cleaned, failed } = await dataExportService.cleanupExpiredExports();
        if (failed > 0) {
          exportCleanupFailed = true;
          lastError ??= Object.assign(new Error("export cleanup partially failed"), {
            code: "EXPORT_CLEANUP_FAILED",
          });
        }
        logger.info(
          "DataRetention",
          `清理了 ${cleaned} 個過期匯出檔案${failed > 0 ? `（失敗 ${failed} 筆）` : ""}`
        );
      });

      // 清理過期聊天室訊息（保留 90 天，使用分批刪除避免鎖表）
      await runStep("過期訊息清除", async () => {
        const ninetyDaysAgo = new Date();
        ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - RAW_MESSAGE_RETENTION_DAYS);
        const deletedViewerMessageCount = await this.batchDeleteViewerMessages(ninetyDaysAgo);
        logger.info("DataRetention", `清理了 ${deletedViewerMessageCount} 則過期訊息`);
      });

      // 清除標記全表清理。緩衝純記憶體，7 天前的
      // marker 不可能再擋到任何訊息；只靠下次清除順刪會永久留存。
      await runStep("清除標記清理", async () => {
        const sevenDaysAgo = new Date(Date.now() - 7 * DAY_MS);
        const deleted = await prisma.viewerMessageClearMarker.deleteMany({
          where: { clearedAt: { lt: sevenDaysAgo } },
        });
        logger.info("DataRetention", `清理了 ${deleted.count} 筆過期清除標記`);

        // watch-time 重算待辦超過 7 天界線
        // 一併清理。補撈只載入 date >= 今天(UTC)-6 天的列（更舊的
        // 重算沒有清除標記 GREATEST 保護），過期列不刪會永久留存。
        const now = new Date();
        const minDate = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
        );
        minDate.setUTCDate(minDate.getUTCDate() - 6);
        const deletedQueue = await prisma.$executeRaw(Prisma.sql`
          DELETE FROM watch_time_recalc_queue
          WHERE date < ${minDate.toISOString().slice(0, 10)}::date
        `);
        logger.info("DataRetention", `清理了 ${deletedQueue} 筆過期 watch-time 重算待辦`);
      });

      // refresh family 過期清理。不再回來登入的人
      // 只靠登入時順刪會永久留列；刪帳匿名化不刪 viewer 列，
      // FK cascade 不觸發，也靠這裡在過期後清掉。
      await runStep("refresh family 清理", async () => {
        const deleted = await deleteExpiredRefreshTokenFamilies();
        logger.info("DataRetention", `清理了 ${deleted} 筆過期 refresh family`);
      });

      // 保留清理與孤兒頻道清除（預設啟用：cheer 身分 365 天、
      // 稽核 IP 90 天、零參照孤兒頻道、刪帳頻道匿名化；env 設
      // 0/false 停用時函式直接回 0、不發 SQL）。四段拆開，任一段
      // 失敗不連帶跳過另外三段；先印實際生效設定，事後查 log 可確認口徑。
      logger.info(
        "DataRetention",
        `保留清理設定：cheer 身分 ${readEnv("CHEER_IDENTITY_RETENTION_DAYS") ?? "停用"} 天、` +
          `稽核 IP ${readEnv("PRIVACY_AUDIT_IP_RETENTION_DAYS") ?? "停用"} 天、` +
          `孤兒頻道清除 ${readEnv("ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS") ? "啟用" : "停用"}、` +
          `刪帳頻道匿名化 ${readEnv("ACCOUNT_DELETION_ANONYMIZE_CHANNELS") ? "啟用" : "停用"}`
      );
      await runStep("cheer 身分保留清理", async () => {
        await cleanupCheerIdentityRetention();
      });
      await runStep("稽核 IP 保留清理", async () => {
        await cleanupPrivacyAuditIpRetention();
      });
      await runStep("孤兒頻道清除", async () => {
        await purgeOrphanChannels();
      });
      await runStep("刪帳頻道匿名化", async () => {
        await anonymizeDeletedChannels();
      });

      // stream_metrics 超過保留天數的合併為每場每小時一筆
      await runStep("stream_metrics 降採樣", async () => {
        const metricCutoff = new Date(Date.now() - STREAM_METRIC_RAW_RETENTION_DAYS * DAY_MS);
        const { merged: mergedMetricHours, hasRemaining } =
          await this.batchDownsampleStreamMetrics(metricCutoff);
        if (hasRemaining) {
          downsampleIncomplete = true;
          lastError ??= Object.assign(new Error("downsample incomplete"), {
            code: "DOWNSAMPLE_INCOMPLETE",
          });
        }
        logger.info(
          "DataRetention",
          `stream_metrics 降採樣：合併了 ${mergedMetricHours} 個小時區段（${STREAM_METRIC_RAW_RETENTION_DAYS} 天前）`
        );
      });

      if (failedSteps.length > 0) {
        logger.error(
          "DataRetention",
          `Job 執行完成，但 ${failedSteps.length} 個步驟失敗: ${failedSteps.join(", ")}`
        );
      } else {
        logger.info("DataRetention", "Job 執行完成");
      }
      const failedCount =
        failedSteps.length + (accountDeletionFailed ? 1 : 0) + (exportCleanupFailed ? 1 : 0);
      recordJobRun(JOB_STATUS_NAME, {
        succeeded: Math.max(0, stepCount - failedCount),
        failed: failedCount,
        incomplete: downsampleIncomplete,
        error: lastError,
      });
    } finally {
      disarmWatchdog();
      this.isRunning = false;
    }
  }
}

// 匯出單例
export const dataRetentionJob = new DataRetentionJob();
