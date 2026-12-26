import cron from "node-cron";
import type { ScheduledTask } from "node-cron";

import { Prisma } from "@prisma/client";
import { readEnv } from "../config/env-schema";
import { prisma } from "../db/prisma";
import { isBackgroundDbContext, runWithBackgroundDb } from "../db/db-context";
import { logger } from "../utils/logger";
import { retryDatabaseOperation } from "../utils/db-retry";
import { runWithWriteGuard } from "../utils/job-write-guard";
import { WriteGuardKeys } from "../constants";
import { armJobStuckWatchdog, DAILY_JOB_STUCK_MS, recordJobRun } from "../utils/job-status";

const JOB_STATUS_NAME = "cleanup-extension-heartbeat-dedup";

// ADP（rescore-2 #13）：台北時間每日 05:20（程序 TZ=UTC 須明示
// timezone；自訂 CLEANUP_HEARTBEAT_DEDUP_CRON 亦以台北解讀）。
const CLEANUP_HEARTBEAT_DEDUP_CRON = process.env.CLEANUP_HEARTBEAT_DEDUP_CRON || "20 5 * * *";
// 第 6 輪審查 VZ：保留天數要有下限。設 0/負數會刪光 dedup 列，24h 內
// 重送失去 DB 去重與區間裁剪、重複計時；非數字變 Invalid Date 讓清理
// 永遠失敗。下限 2 天涵蓋 pending 24h 重試窗加時鐘誤差。
// WM：readEnv 寬鬆退 14；`|| 14` 保留「0 視為未設」語意，clamp 保留下限 2。
const HEARTBEAT_DEDUP_RETENTION_DAYS = Math.max(2, readEnv("HEARTBEAT_DEDUP_RETENTION_DAYS") || 14);
const HEARTBEAT_DEDUP_CLEANUP_BATCH_SIZE = Math.max(
  1,
  readEnv("HEARTBEAT_DEDUP_CLEANUP_BATCH_SIZE")
);

export class CleanupExtensionHeartbeatDedupJob {
  private isRunning = false;

  async run(): Promise<void> {
    // ADP（rescore-2 #10）：批次 job 走 job 連線池
    if (!isBackgroundDbContext()) {
      return runWithBackgroundDb(() => this.run());
    }
    if (this.isRunning) {
      logger.warn("Jobs", "Heartbeat dedup cleanup 正在執行中，跳過...");
      return;
    }

    this.isRunning = true;
    const cutoff = new Date(Date.now() - HEARTBEAT_DEDUP_RETENTION_DAYS * 24 * 60 * 60 * 1000);

    let deletedTotal = 0;
    // YY：卡住看門狗（分批 DELETE 是寫入不包逾時，卡住交看門狗）
    const disarmWatchdog = armJobStuckWatchdog(JOB_STATUS_NAME, DAILY_JOB_STUCK_MS);
    try {
      while (true) {
        const deletedCount = await runWithWriteGuard(
          WriteGuardKeys.CLEANUP_HEARTBEAT_DEDUP,
          () =>
            retryDatabaseOperation(() =>
              prisma.$executeRaw(
                Prisma.sql`
                DELETE FROM extension_heartbeat_dedups
                WHERE id IN (
                  SELECT id
                  FROM extension_heartbeat_dedups
                  WHERE "createdAt" < ${cutoff}
                  LIMIT ${HEARTBEAT_DEDUP_CLEANUP_BATCH_SIZE}
                )
              `
              )
            ),
          { bulkDelete: true }
        );

        const deletedInBatch = Number(deletedCount);
        deletedTotal += deletedInBatch;

        if (deletedInBatch < HEARTBEAT_DEDUP_CLEANUP_BATCH_SIZE) {
          break;
        }
      }

      if (deletedTotal > 0) {
        logger.info(
          "Jobs",
          `Heartbeat dedup cleanup 完成，刪除 ${deletedTotal} 筆（保留 ${HEARTBEAT_DEDUP_RETENTION_DAYS} 天）`
        );
      }
      recordJobRun(JOB_STATUS_NAME, { succeeded: deletedTotal, failed: 0 });
    } catch (error) {
      logger.error("Jobs", "Heartbeat dedup cleanup 失敗", error);
      recordJobRun(JOB_STATUS_NAME, { succeeded: deletedTotal, failed: 1, error });
    } finally {
      disarmWatchdog();
      this.isRunning = false;
    }
  }
}

export const cleanupExtensionHeartbeatDedupJobInstance = new CleanupExtensionHeartbeatDedupJob();

// 第 4 輪審查 AB：工廠函式，import 時不啟動（node-cron schedule() 會立即開始），
// 由 jobs/index 分階段呼叫並收集 task 以便關機停止。
export function startCleanupExtensionHeartbeatDedupJob(): ScheduledTask {
  return cron.schedule(
    CLEANUP_HEARTBEAT_DEDUP_CRON,
    async () => {
      await cleanupExtensionHeartbeatDedupJobInstance.run();
    },
    { timezone: "Asia/Taipei" }
  );
}
