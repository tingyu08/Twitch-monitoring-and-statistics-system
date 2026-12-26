/**
 * Data Export 過期/孤兒檔案清理（AEF 自 data-export.service 拆出）。
 */
import { prisma } from "../db/prisma";
import * as fs from "fs";
import * as path from "path";
import { logger } from "../utils/logger";
import { ExportJobStatus } from "../types/db-values";
import {
  EXPORT_DIR,
  EXPORT_EXPIRY_HOURS,
  EXPORT_NAME_PREFIX,
  STALE_PROCESSING_JOB_TTL_MS,
} from "./data-export.shared";

export interface ExportCleanupResult {
  cleaned: number;
  /** AET（#75）：刪檔失敗筆數（分欄計數，同一檔在 row 清理與 sweep
   * 各失敗一次會各計一次），供 job 標 partial 與彙總 log。 */
  failed: number;
}

function errnoOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? "unknown";
}

/**
 * 清理過期的匯出檔案
 */
export async function cleanupExpiredExports(): Promise<ExportCleanupResult> {
  const now = new Date();

  // 找到所有過期的匯出任務
  // 不再只看 status: "completed"——修完之後 failed 的 row
  // 不會再有 downloadPath，但歷史上已存在的孤兒檔（failed 卻有 downloadPath
  // 的 row、標 failed 也失敗的殘留 row）也要能被清掉；把狀態改成 expired
  // 沒有壞處，errorMessage 還會保留。
  const expiredJobs = await prisma.exportJob.findMany({
    where: {
      expiresAt: { lte: now },
      downloadPath: { not: null },
    },
  });

  let cleaned = 0;
  let failed = 0;
  const failureErrnos: string[] = [];
  const expiredJobIds = expiredJobs.map((job) => job.id);

  // AET（#75）：直接 unlink，只有 ENOENT 算不存在；舊 pathExists 把
  // EACCES 當不存在會不刪、不記、還清掉 downloadPath 變孤兒。
  const deleteResults = await Promise.allSettled(
    expiredJobs
      .map((job) => job.downloadPath)
      .filter((downloadPath): downloadPath is string => Boolean(downloadPath))
      .map(async (downloadPath) => {
        try {
          await fs.promises.unlink(downloadPath);
          return true;
        } catch (error) {
          if (errnoOf(error) === "ENOENT") return false;
          throw error;
        }
      })
  );

  for (const result of deleteResults) {
    if (result.status === "fulfilled" && result.value) {
      cleaned++;
    } else if (result.status === "rejected") {
      failed++;
      failureErrnos.push(errnoOf(result.reason));
    }
  }

  if (expiredJobIds.length > 0) {
    await prisma.exportJob.updateMany({
      where: { id: { in: expiredJobIds } },
      data: {
        downloadPath: null,
        status: ExportJobStatus.EXPIRED,
      },
    });
  }

  // 目錄掃描當後備，取代一次性手動清理——涵蓋歷史孤兒檔、
  // process 在 processing 期間被 kill（ZIP 已寫好、row 還沒更新，之後只會
  // 被 stale reclaim 收掉 row，檔案沒人管）、以及任何沒料到的路徑。
  // expiresAt 在建立 job 時就設定（EXPORT_EXPIRY_HOURS 後），檔案 mtime
  // 一定晚於這個時間，所以超過「有效期 + 1 小時」的 ZIP 一定已經過期，
  // 不需要查 DB 對照。只比對 .zip，不碰還在產生中的暫存目錄。
  const orphanSweep = await sweepOrphanExportZips(now);
  cleaned += orphanSweep.swept;
  failed += orphanSweep.failed;
  failureErrnos.push(...orphanSweep.failureErrnos);
  // 匯出中途 process 被 kill 會留下含個資明文的暫存目錄。
  cleaned += await sweepStaleExportTempDirs(now);

  if (cleaned > 0) {
    logger.info("DataExport", `已清理 ${cleaned} 個過期的匯出檔案`);
  }
  if (failed > 0) {
    // 彙總只記 errno 分佈，不記路徑（檔名含 viewerId 前綴）。
    const counts = new Map<string, number>();
    for (const errno of failureErrnos) counts.set(errno, (counts.get(errno) ?? 0) + 1);
    logger.error(
      "DataExport",
      `清理匯出檔案失敗 ${failed} 筆（errorCode：${Array.from(
        counts,
        ([errno, count]) => `${errno}×${count}`
      ).join(", ")}），檔案留待下輪 sweep`
    );
  }

  return { cleaned, failed };
}

/**
 * 掃描 EXPORT_DIR，刪除超過有效期的孤兒匯出 ZIP（DB 裡沒有對應 row、
 * 或 row 的 downloadPath 已經不在了）。失敗只 log，不影響呼叫端。
 */
async function sweepOrphanExportZips(
  now: Date
): Promise<{ swept: number; failed: number; failureErrnos: string[] }> {
  const cutoffMs = now.getTime() - (EXPORT_EXPIRY_HOURS + 1) * 60 * 60 * 1000;
  let swept = 0;
  let failed = 0;
  const failureErrnos: string[] = [];
  let fileNames: string[];
  try {
    fileNames = await fs.promises.readdir(EXPORT_DIR);
  } catch (error) {
    logger.error("DataExport", "掃描匯出目錄失敗", error);
    return { swept: 0, failed: 1, failureErrnos: [errnoOf(error)] };
  }

  for (const fileName of fileNames) {
    if (!fileName.startsWith("viewer-data-export-") || !fileName.endsWith(".zip")) {
      continue;
    }
    const filePath = path.join(EXPORT_DIR, fileName);
    try {
      const stat = await fs.promises.stat(filePath);
      if (stat.mtimeMs > cutoffMs) {
        continue;
      }
      await fs.promises.unlink(filePath);
      swept++;
    } catch (error) {
      if (errnoOf(error) === "ENOENT") continue;
      failed++;
      failureErrnos.push(errnoOf(error));
    }
  }

  return { swept, failed, failureErrnos };
}

/** EXPORT_DIR 下以匯出前綴開頭、非 .zip 的項目（暫存目錄候選）。 */
async function listExportTempDirCandidates(): Promise<string[]> {
  let fileNames: string[];
  try {
    fileNames = await fs.promises.readdir(EXPORT_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      logger.error("DataExport", "掃描匯出暫存目錄失敗", error);
    }
    return [];
  }
  return fileNames.filter(
    (fileName) => fileName.startsWith(EXPORT_NAME_PREFIX) && !fileName.endsWith(".zip")
  );
}

/**
 * 匯出途中 process 被 kill（部署、OOM）時 generateExport 的
 * catch/rm 不會執行，暫存目錄（JSON/CSV 明文個資）永遠留在 EXPORT_DIR。
 * 刪除 mtime 超過 STALE_PROCESSING_JOB_TTL_MS（預設 2h）的匯出暫存目錄：
 * 超過這個時間的 processing job 本來就會被 stale reclaim 判定逾時，
 * 不會誤刪仍在產生中的目錄（含其他 instance 的 worker）。
 * 由每日 cleanup 與資料保留 job 啟動時呼叫；失敗只 log。
 */
export async function sweepStaleExportTempDirs(now: Date = new Date()): Promise<number> {
  const cutoffMs = now.getTime() - STALE_PROCESSING_JOB_TTL_MS;
  const dirNames = await listExportTempDirCandidates();
  let swept = 0;
  for (const dirName of dirNames) {
    const dirPath = path.join(EXPORT_DIR, dirName);
    try {
      const stat = await fs.promises.stat(dirPath);
      if (!stat.isDirectory() || stat.mtimeMs > cutoffMs) {
        continue;
      }
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      swept++;
    } catch (error) {
      logger.error("DataExport", `清理逾時匯出暫存目錄失敗（${dirPath}）`, error);
    }
  }

  if (swept > 0) {
    logger.warn("DataExport", `已清理 ${swept} 個逾時的匯出暫存目錄`);
  }
  return swept;
}

/**
 * 帳號刪除時，依被刪除的 export job id 一併刪掉對應暫存目錄
 * （目錄名含 jobId）。舊格式（不含 jobId）的目錄交給 sweepStaleExportTempDirs。
 * 若該 job 仍在產生中，刪目錄會讓 generateExport 寫檔失敗並走既有清理路徑。
 */
export async function removeExportTempDirsForJobs(jobIds: string[]): Promise<number> {
  if (jobIds.length === 0) {
    return 0;
  }
  const dirNames = await listExportTempDirCandidates();
  let removed = 0;
  for (const dirName of dirNames) {
    if (!jobIds.some((jobId) => dirName.includes(`-${jobId}-`))) {
      continue;
    }
    const dirPath = path.join(EXPORT_DIR, dirName);
    try {
      const stat = await fs.promises.stat(dirPath);
      if (!stat.isDirectory()) {
        continue;
      }
      await fs.promises.rm(dirPath, { recursive: true, force: true });
      removed++;
    } catch (error) {
      logger.error("DataExport", `刪除匯出暫存目錄失敗（${dirPath}）`, error);
    }
  }
  return removed;
}
