/**
 * Data Export Service
 * 生成觀眾資料匯出包 (JSON + CSV + ZIP)
 *
 * Story 2.5: 觀眾隱私與授權控制
 */

import { prisma } from "../db/prisma";
import type { ExportJob } from "@prisma/client";
import * as fs from "fs";
import * as path from "path";
import { once } from "events";
import archiver from "archiver";
import { hashLogId } from "../utils/log-hash";
import { readEnv } from "../config/env-schema";
import { logger } from "../utils/logger";
import { ExportJobStatus, PrivacyAuditAction } from "../types/db-values";

// 匯出檔案存放目錄
const EXPORT_DIR = readEnv("EXPORT_STORAGE_PATH");
// 匯出檔案有效期（小時）
const EXPORT_EXPIRY_HOURS = readEnv("EXPORT_EXPIRY_HOURS");
// processing 卡住多久才算逾時可回收。正常匯出幾分鐘
// 就完成，2 小時很安全；memory-adapter 模式下重啟後沒有 worker 會再碰
// 舊 job，靠這個在建立新匯出時釋放位置。
const STALE_PROCESSING_JOB_TTL_MS = readEnv("EXPORT_STALE_PROCESSING_JOB_TTL_MS");
// errorMessage 會經 API 回給使用者，只存固定訊息；原始錯誤只進 logger。
const EXPORT_FAILED_USER_MESSAGE = "匯出失敗，請稍後重新匯出";
const EXPORT_RETRYING_USER_MESSAGE = "匯出暫時失敗，系統將自動重試";
// 入列失敗原因（AAB）：佇列滿與連線/入列錯誤文案分開，errorMessage
// 會經 getExportStatus 回給使用者，只存固定文案、原始錯誤只進 logger。
export type ExportEnqueueFailureReason = "queue-full" | "enqueue-error";
const EXPORT_ENQUEUE_FAILED_MESSAGES: Record<ExportEnqueueFailureReason, string> = {
  "queue-full": "匯出系統繁忙，請稍後重新匯出",
  "enqueue-error": "匯出任務未能啟動，請稍後重新匯出",
};
const EXPORT_NAME_PREFIX = "viewer-data-export-";

export interface ExportJobResult {
  success: boolean;
  message: string;
  job?: ExportJob;
  downloadPath?: string;
  queued?: boolean;
}

// 匯出資料類型定義
interface ExportViewerData {
  id: string;
  twitchUserId: string;
  displayName: string | null;
  createdAt: Date;
  updatedAt: Date;
  privacyConsent: {
    consentVersion: string;
    consentGivenAt: Date;
    collectDailyWatchTime: boolean;
    collectWatchTimeDistribution: boolean;
    collectMonthlyAggregates: boolean;
    collectChatMessages: boolean;
    collectInteractions: boolean;
    collectInteractionFrequency: boolean;
    collectBadgeProgress: boolean;
    collectFootprintData: boolean;
    collectRankings: boolean;
    collectRadarAnalysis: boolean;
    updatedAt: Date;
  } | null;
}

/**
 * Helper: Check if a path exists (async)
 */
async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Prisma P2025：要更新/刪除的記錄不存在（列在操作期間被刪掉）。 */
function isRecordNotFoundError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2025";
}

/** 盡力刪除檔案（失敗只 log，不丟錯）。 */
async function unlinkBestEffort(filePath: string): Promise<boolean> {
  try {
    if (!(await pathExists(filePath))) {
      return false;
    }
    await fs.promises.unlink(filePath);
    return true;
  } catch (error) {
    logger.error("DataExport", `刪除匯出檔案失敗（${filePath}）`, error);
    return false;
  }
}

export class DataExportService {
  private initialized = false;

  /**
   * Initialize export directory (called lazily)
   */
  private async ensureExportDir(): Promise<void> {
    if (this.initialized) return;

    const exists = await pathExists(EXPORT_DIR);
    if (!exists) {
      await fs.promises.mkdir(EXPORT_DIR, { recursive: true });
    }
    this.initialized = true;
  }

  /**
   * 建立並執行匯出任務
   * 只建立任務，實際處理交給 queue worker
   */
  async createExportJob(viewerId: string): Promise<ExportJobResult> {
    // Ensure export directory exists
    await this.ensureExportDir();

    // 檢查觀眾是否存在
    const viewer = await prisma.viewer.findUnique({
      where: { id: viewerId },
      select: { id: true },
    });

    if (!viewer) {
      return {
        success: false,
        message: "找不到觀眾記錄",
      };
    }

    // 重啟後卡住的匯出。memory-adapter 模式下沒有
    // BullMQ，processExportJob 在記憶體 queue 裡跑；重啟後舊 job 列還留在
    // processing、沒有任何 worker 會再碰它，既有任務檢查會讓使用者 24 小時
    // 內都建不出新匯出。建立前先把建立超過 2 小時的 processing job 標成
    // failed，讓出位置；舊 job 就算之後被 worker 撿到，processExportJob
    // 對 failed 早退（AAB），不會再寫回 completed。不用排程回收，
    // 建立時回收就夠了。
    const staleThreshold = new Date(Date.now() - STALE_PROCESSING_JOB_TTL_MS);
    const reclaimed = await prisma.exportJob.updateMany({
      where: {
        viewerId,
        status: ExportJobStatus.PROCESSING,
        createdAt: { lt: staleThreshold },
      },
      data: {
        status: ExportJobStatus.FAILED,
        errorMessage: "匯出任務逾時（超過 2 小時未完成），已自動釋放",
      },
    });
    if (reclaimed.count > 0) {
      // 關聯改用 hashLogId 短 hash，不記 viewerId 明文
      logger.warn(
        "DataExport",
        `已回收 ${reclaimed.count} 個逾時的匯出任務 (viewer=${hashLogId(viewerId)})`
      );
    }

    // 同時送出兩次匯出請求會建兩個 job。用 advisory
    // lock 把「檢查既有 job + 建立」串行化（同一 viewer）。
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`export:${viewerId}`}))`;
      const existingJob = await tx.exportJob.findFirst({
        where: {
          viewerId,
          status: { in: [ExportJobStatus.PROCESSING, ExportJobStatus.COMPLETED] },
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: "desc" },
      });

      if (existingJob) {
        const completedFileMissing =
          existingJob.status === ExportJobStatus.COMPLETED &&
          (!existingJob.downloadPath || !(await pathExists(existingJob.downloadPath)));
        if (!completedFileMissing) {
          return {
            success: true,
            message: "已有可用的匯出任務",
            job: existingJob,
            queued: false,
          };
        }
        // 部署重建容器後 DB 仍是 completed、檔案卻消失，
        // 不能再把使用者擋在「已有可用任務」；標 expired 後建立新任務。
        // 刻意維持 update（AAB 與 Claude 辯論）：並行刪帳刪列時 P2025
        // 中止交易，避免替已刪除的 viewer 再建新匯出；勿改 updateMany。
        await tx.exportJob.update({
          where: { id: existingJob.id },
          data: {
            status: ExportJobStatus.EXPIRED,
            downloadPath: null,
            errorMessage: "匯出檔案已遺失，請重新匯出",
          },
        });
      }

      const expiresAt = new Date();
      expiresAt.setHours(expiresAt.getHours() + EXPORT_EXPIRY_HOURS);

      const job = await tx.exportJob.create({
        data: {
          viewerId,
          status: ExportJobStatus.PROCESSING,
          expiresAt,
        },
      });

      return {
        success: true,
        message: "資料匯出任務已建立",
        job,
        queued: true,
      };
    });
  }

  /**
   * @param options.isFinalAttempt 佇列會自動重試；只有最後一次
   *   嘗試失敗才標 failed，中間失敗維持 processing（避免使用者看到 failed 後
   *   又被重試改回 completed，或 failed 讓出位置後重複建立匯出）。直接呼叫
   *   （無佇列重試）時預設為 true。
   */
  async processExportJob(jobId: string, options: { isFinalAttempt?: boolean } = {}): Promise<void> {
    const isFinalAttempt = options.isFinalAttempt ?? true;
    const job = await prisma.exportJob.findUnique({ where: { id: jobId } });

    if (!job) {
      logger.warn("DataExport", `Job not found: ${jobId}`);
      return;
    }

    // failed 也是終態（AAB）：入列失敗標 failed 後佇列其實已收下、
    // 或排隊逾 2 小時被回收後才輪到時，不再產生含個資的 ZIP——完成
    // 更新帶 processing 條件本來就寫不回去，只剩白工與刪檔。非最後
    // 一次嘗試失敗維持 processing，不影響佇列重試。
    if (
      job.status === ExportJobStatus.COMPLETED ||
      job.status === ExportJobStatus.EXPIRED ||
      job.status === ExportJobStatus.FAILED
    ) {
      return;
    }

    // 若 job 列在產生匯出期間被刪掉（例如帳號刪除），
    // 完成更新會丟 P2025，剛產生的 ZIP 會變成孤兒檔案（cleanup 只靠 rows
    // 找檔案，永遠清不掉，裡面還有個人資料）。記錄 downloadPath，
    // P2025 時把檔案清掉，不再嘗試標示 failed（列已不存在）。
    // 完成更新與 audit log 改用同一個 batch transaction——
    // audit 是隱私合規紀錄，「每個 completed 的匯出都有一筆 audit」值得保留；
    // audit 失敗時整筆 rollback，catch 刪檔、標 failed，佇列重試會重新產生。
    let downloadPath: string | undefined;
    try {
      downloadPath = await this.generateExport(job.viewerId, job.id);

      // 完成更新帶 status='processing' 條件，清除訊息已失效的
      // job 不被標回 completed（舊檔含已刪資料）
      const completed = await prisma.$transaction(async (tx) => {
        const updated = await tx.exportJob.updateMany({
          where: { id: job.id, status: ExportJobStatus.PROCESSING },
          data: { status: ExportJobStatus.COMPLETED, downloadPath, errorMessage: null },
        });
        if (updated.count === 0) return false;
        // 第 6 輪審查 VT：expiresAt 建立 job 時必設定；null 代表資料異常，
        // 明確 throw 讓交易回滾走既有 failed 路徑，不可默默變成永不過期
        if (!job.expiresAt) throw new Error("ExportJob.expiresAt 不可為 null");
        await tx.privacyAuditLog.create({
          data: {
            viewerId: job.viewerId,
            action: PrivacyAuditAction.DATA_EXPORTED,
            details: JSON.stringify({
              jobId: job.id,
              expiresAt: job.expiresAt.toISOString(),
            }),
          },
        });
        return true;
      });
      if (!completed) {
        await unlinkBestEffort(downloadPath);
        return;
      }
    } catch (error) {
      if (isRecordNotFoundError(error)) {
        if (downloadPath) {
          await unlinkBestEffort(downloadPath);
        }
        logger.warn("DataExport", `匯出工作 ${job.id} 在產生期間被刪除，已清除剛產生的檔案`);
        return;
      }

      // 不論哪一步失敗，只要 ZIP 已產生就先清掉——
      // 否則完成更新失敗（downloadPath 沒寫進 row）或 audit 失敗（row 已是
      // completed 但檔案還在）都會留下孤兒檔；佇列有 attempts: 3，缺口
      // 發生一次會重試再產生一個，孤兒檔會乘以 3。downloadPath 只在
      // generateExport 成功回傳後才賦值，失敗時是 undefined，不會誤刪。
      // 注意「不確定是否已 commit」的邊界：連線在 COMMIT 後才斷時 DB 其實
      // 已是 completed，但檔案被刪了——下載端有 existsSync 防護，cleanup
      // 之後也會把它標成 expired，可以接受。
      if (downloadPath) {
        await unlinkBestEffort(downloadPath);
      }

      // 原始錯誤只進 logger（可能含檔案路徑、DB 主機等內部
      // 細節），DB 的 errorMessage 會回給使用者，只存固定訊息。
      logger.error(
        "DataExport",
        `匯出工作 ${job.id} 失敗（${isFinalAttempt ? "最後一次嘗試" : "將由佇列重試"}）`,
        error
      );

      // 標 failed 時同時把 downloadPath 寫回 null，避免 row 指向已刪除的檔案。
      // 標 failed 本身也可能失敗（例如 DB 斷線），那時不要蓋掉原始錯誤。
      // 非最後一次嘗試只更新 errorMessage、維持 processing。
      try {
        await prisma.exportJob.updateMany({
          where: { id: job.id, status: ExportJobStatus.PROCESSING },
          data: isFinalAttempt
            ? {
                status: ExportJobStatus.FAILED,
                downloadPath: null,
                errorMessage: EXPORT_FAILED_USER_MESSAGE,
              }
            : {
                downloadPath: null,
                errorMessage: EXPORT_RETRYING_USER_MESSAGE,
              },
        });
      } catch (markFailedError) {
        logger.error("DataExport", `匯出工作 ${job.id} 標示失敗時又失敗`, markFailedError);
      }

      throw error;
    }
  }

  /**
   * 生成匯出資料並打包成 ZIP
   */
  private async generateExport(viewerId: string, jobId: string): Promise<string> {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    // 名稱帶 jobId（viewerId 只取前 8 碼可能撞名），帳號刪除時
    // 才能精確找到該 viewer 的暫存目錄。ZIP 同名延用，前綴與 .zip 結尾不變，
    // 既有 ZIP 掃描與下載（downloadPath 存完整路徑）都相容。
    const exportName = `${EXPORT_NAME_PREFIX}${viewerId.slice(0, 8)}-${jobId}-${timestamp}`;
    const exportDir = path.join(EXPORT_DIR, exportName);
    const zipPath = path.join(EXPORT_DIR, `${exportName}.zip`);

    // 建立暫存目錄
    await fs.promises.mkdir(exportDir, { recursive: true });
    await fs.promises.mkdir(path.join(exportDir, "json"), { recursive: true });
    await fs.promises.mkdir(path.join(exportDir, "csv"), { recursive: true });

    try {
      // 獲取所有資料
      const viewer = await prisma.viewer.findUnique({
        where: { id: viewerId },
        include: {
          privacyConsent: true,
        },
      });

      if (!viewer) {
        throw new Error("找不到觀眾記錄");
      }

      // 生成 JSON 檔案
      await this.generateJsonFiles(exportDir, {
        viewer,
      });
      await this.generateAuditLogJson(exportDir, viewerId);
      await this.generateLifetimeStatsJson(exportDir, viewerId);
      await this.generateFollowsJson(exportDir, viewerId);
      await this.generateCheerEventsJson(exportDir, viewer.twitchUserId);

      await this.generateDailyStatsFiles(exportDir, viewerId);
      await this.generateMessageAggFiles(exportDir, viewerId);

      // 生成 README
      await this.generateReadme(exportDir);

      // 打包成 ZIP
      await this.createZipArchive(exportDir, zipPath);

      // 清理暫存目錄
      await fs.promises.rm(exportDir, { recursive: true, force: true });

      return zipPath;
    } catch (error) {
      // 清理暫存目錄
      const exists = await pathExists(exportDir);
      if (exists) {
        await fs.promises.rm(exportDir, { recursive: true, force: true });
      }
      // zipPath 不在 exportDir 底下，半成品 ZIP 不會被上面
      // 的 rm 清掉（例如 createZipArchive 寫到一半失敗），也要清掉。
      await unlinkBestEffort(zipPath);
      throw error;
    }
  }

  /**
   * 生成 JSON 檔案
   */
  private async generateJsonFiles(
    exportDir: string,
    data: {
      viewer: ExportViewerData;
    }
  ): Promise<void> {
    const jsonDir = path.join(exportDir, "json");

    // profile.json - 基本資料
    const profile = {
      id: data.viewer.id,
      twitchUserId: data.viewer.twitchUserId,
      displayName: data.viewer.displayName,
      createdAt: data.viewer.createdAt,
      updatedAt: data.viewer.updatedAt,
    };
    await fs.promises.writeFile(
      path.join(jsonDir, "profile.json"),
      JSON.stringify(profile, null, 2)
    );

    // privacy-settings.json - 隱私設定
    if (data.viewer.privacyConsent) {
      const privacySettings = {
        consentVersion: data.viewer.privacyConsent.consentVersion,
        consentGivenAt: data.viewer.privacyConsent.consentGivenAt,
        collectDailyWatchTime: data.viewer.privacyConsent.collectDailyWatchTime,
        collectWatchTimeDistribution: data.viewer.privacyConsent.collectWatchTimeDistribution,
        collectMonthlyAggregates: data.viewer.privacyConsent.collectMonthlyAggregates,
        collectChatMessages: data.viewer.privacyConsent.collectChatMessages,
        collectInteractions: data.viewer.privacyConsent.collectInteractions,
        collectInteractionFrequency: data.viewer.privacyConsent.collectInteractionFrequency,
        collectBadgeProgress: data.viewer.privacyConsent.collectBadgeProgress,
        collectFootprintData: data.viewer.privacyConsent.collectFootprintData,
        collectRankings: data.viewer.privacyConsent.collectRankings,
        collectRadarAnalysis: data.viewer.privacyConsent.collectRadarAnalysis,
        updatedAt: data.viewer.privacyConsent.updatedAt,
      };
      await fs.promises.writeFile(
        path.join(jsonDir, "privacy-settings.json"),
        JSON.stringify(privacySettings, null, 2)
      );
    }
  }

  // 匯出納入隱私審計記錄（含 IP/User-Agent），
  // 政策宣稱完整副本，存取權涵蓋此類資料
  private async generateAuditLogJson(exportDir: string, viewerId: string): Promise<void> {
    const logs = await prisma.privacyAuditLog.findMany({
      where: { viewerId },
      orderBy: { timestamp: "asc" },
      select: { action: true, details: true, ipAddress: true, userAgent: true, timestamp: true },
    });
    await fs.promises.writeFile(
      path.join(exportDir, "json", "privacy-audit-log.json"),
      JSON.stringify(logs, null, 2)
    );
  }

  // 追蹤清單也是個人資料，政策宣稱完整副本須納入匯出
  private async generateFollowsJson(exportDir: string, viewerId: string): Promise<void> {
    const follows = await prisma.userFollow.findMany({
      where: { userId: viewerId, userType: "viewer" },
      include: { channel: { select: { channelName: true } } },
      orderBy: { followedAt: "asc" },
    });
    const rows = follows.map((f) => ({
      channelName: f.channel?.channelName,
      followedAt: f.followedAt,
    }));
    await fs.promises.writeFile(
      path.join(exportDir, "json", "follows.json"),
      JSON.stringify(rows, null, 2)
    );
  }

  // 本人 cheer 也是個資，完整副本須納入匯出
  private async generateCheerEventsJson(
    exportDir: string,
    twitchUserId: string | null
  ): Promise<void> {
    const rows = twitchUserId
      ? await prisma.cheerEvent.findMany({
          where: { twitchUserId },
          select: {
            bits: true,
            message: true,
            isAnonymous: true,
            cheeredAt: true,
            streamer: { select: { displayName: true } },
          },
          orderBy: { cheeredAt: "asc" },
        })
      : [];
    await fs.promises.writeFile(
      path.join(exportDir, "json", "cheer-events.json"),
      JSON.stringify(
        rows.map((r) => ({
          channelName: r.streamer?.displayName,
          bits: r.bits,
          message: r.message,
          isAnonymous: r.isAnonymous,
          cheeredAt: r.cheeredAt,
        })),
        null,
        2
      )
    );
  }

  private async generateLifetimeStatsJson(exportDir: string, viewerId: string): Promise<void> {
    const jsonPath = path.join(exportDir, "json", "lifetime-stats.json");
    const jsonStream = this.createExportWriteStream(jsonPath);
    try {
      await this.writeLine(jsonStream, "[\n");

      let isFirst = true;
      let cursorId: string | undefined;

      while (true) {
        const batch = await prisma.viewerChannelLifetimeStats.findMany({
          where: { viewerId, ...(cursorId ? { id: { gt: cursorId } } : {}) },
          include: { channel: { select: { channelName: true } } },
          orderBy: { id: "asc" },
          take: 200,
        });

        if (batch.length === 0) {
          break;
        }

        for (const stat of batch) {
          const row = {
            channelName: stat.channel?.channelName,
            totalWatchTimeMinutes: stat.totalWatchTimeMinutes,
            totalSessions: stat.totalSessions,
            totalMessages: stat.totalMessages,
            totalChatMessages: stat.totalChatMessages,
            totalSubscriptions: stat.totalSubscriptions,
            totalCheers: stat.totalCheers,
            totalBits: stat.totalBits,
            trackingDays: stat.trackingDays,
            longestStreakDays: stat.longestStreakDays,
            firstWatchedAt: stat.firstWatchedAt,
            lastWatchedAt: stat.lastWatchedAt,
          };

          await this.writeLine(
            jsonStream,
            `${isFirst ? "" : ",\n"}${JSON.stringify(row, null, 2)}`
          );
          isFirst = false;
        }

        cursorId = batch[batch.length - 1]?.id;
        if (batch.length < 200) {
          break;
        }
      }

      await this.writeLine(jsonStream, "\n]\n");
      await this.endStream(jsonStream);
    } finally {
      jsonStream.destroy();
    }
  }

  // 匯出寫檔 stream 必須掛 error listener，否則磁碟滿
  // 等錯誤變成 uncaughtException，整個 process graceful shutdown。
  private readonly streamErrors = new WeakMap<fs.WriteStream, Error>();

  private createExportWriteStream(filePath: string): fs.WriteStream {
    const stream = fs.createWriteStream(filePath, { encoding: "utf8" });
    stream.on("error", (error) => {
      this.streamErrors.set(stream, error);
    });
    return stream;
  }

  private async writeLine(stream: fs.WriteStream, content: string): Promise<void> {
    const existingError = this.streamErrors.get(stream);
    if (existingError) throw existingError;
    if (stream.write(content)) {
      return;
    }
    const abort = new AbortController();
    try {
      await Promise.race([
        once(stream, "drain", { signal: abort.signal }),
        once(stream, "error", { signal: abort.signal }).then(([error]) => {
          throw error as Error;
        }),
      ]);
    } catch (error) {
      stream.destroy();
      throw error;
    } finally {
      abort.abort();
    }
    const error = this.streamErrors.get(stream);
    if (error) throw error;
  }

  private async endStream(stream: fs.WriteStream): Promise<void> {
    const existingError = this.streamErrors.get(stream);
    if (existingError) {
      stream.destroy();
      throw existingError;
    }
    await new Promise<void>((resolve, reject) => {
      stream.once("error", reject);
      stream.end(() => {
        const error = this.streamErrors.get(stream);
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private async generateDailyStatsFiles(exportDir: string, viewerId: string): Promise<void> {
    const jsonPath = path.join(exportDir, "json", "watch-time-stats.json");
    const csvPath = path.join(exportDir, "csv", "watch-time-daily.csv");
    const jsonStream = this.createExportWriteStream(jsonPath);
    const csvStream = this.createExportWriteStream(csvPath);
    try {
      await this.writeLine(jsonStream, "[\n");
      await this.writeLine(csvStream, "\ufeff日期,頻道,觀看秒數,觀看分鐘,留言數,表情數\n");

      let isFirst = true;
      let cursorId: string | undefined;

      while (true) {
        const batch = await prisma.viewerChannelDailyStat.findMany({
          where: { viewerId, ...(cursorId ? { id: { gt: cursorId } } : {}) },
          include: { channel: { select: { channelName: true } } },
          orderBy: { id: "asc" },
          take: 200,
        });

        if (batch.length === 0) break;

        for (const stat of batch) {
          const jsonRow = {
            date: stat.date,
            channelName: stat.channel?.channelName,
            watchSeconds: stat.watchSeconds,
            messageCount: stat.messageCount,
            emoteCount: stat.emoteCount,
          };

          await this.writeLine(
            jsonStream,
            `${isFirst ? "" : ",\n"}${JSON.stringify(jsonRow, null, 2)}`
          );
          isFirst = false;

          await this.writeLine(
            csvStream,
            `${stat.date.toISOString().split("T")[0]},${stat.channel?.channelName || ""},${
              stat.watchSeconds
            },${Math.round(stat.watchSeconds / 60)},${stat.messageCount},${stat.emoteCount}\n`
          );
        }

        cursorId = batch[batch.length - 1].id;
      }

      await this.writeLine(jsonStream, "\n]");
      await this.endStream(jsonStream);
      await this.endStream(csvStream);
    } finally {
      jsonStream.destroy();
      csvStream.destroy();
    }
  }

  private async generateMessageAggFiles(exportDir: string, viewerId: string): Promise<void> {
    const jsonPath = path.join(exportDir, "json", "message-stats.json");
    const csvPath = path.join(exportDir, "csv", "messages-daily.csv");
    const jsonStream = this.createExportWriteStream(jsonPath);
    const csvStream = this.createExportWriteStream(csvPath);
    try {
      await this.writeLine(jsonStream, "[\n");
      await this.writeLine(
        csvStream,
        "\ufeff日期,頻道,總留言數,聊天訊息,訂閱,Cheer,禮物訂閱,Raid,Bits數\n"
      );

      let isFirst = true;
      // 聚合 job 每小時 replaceDay 會刪除重建當日列（換新 uuid），
      // 用 id cursor 時游標列被刪會讓 Prisma 回空/錯位，且新 id 排序不定會漏列或重複。
      // 改依穩定唯一鍵做 keyset 分頁。
      // 排序/游標改為 (channelId, date)，對齊唯一索引
      // (viewerId, channelId, date)；原 (date, channelId) 用不到索引，每頁都要全掃排序。
      let lastKey: { channelId: string; date: Date } | undefined;

      while (true) {
        const batch = await prisma.viewerChannelMessageDailyAgg.findMany({
          where: lastKey
            ? {
                viewerId,
                OR: [
                  { channelId: { gt: lastKey.channelId } },
                  { channelId: lastKey.channelId, date: { gt: lastKey.date } },
                ],
              }
            : { viewerId },
          include: { channel: { select: { channelName: true } } },
          orderBy: [{ channelId: "asc" }, { date: "asc" }],
          take: 200,
        });

        if (batch.length === 0) break;

        for (const agg of batch) {
          const jsonRow = {
            date: agg.date,
            channelName: agg.channel?.channelName,
            totalMessages: agg.totalMessages,
            chatMessages: agg.chatMessages,
            subscriptions: agg.subscriptions,
            cheers: agg.cheers,
            giftSubs: agg.giftSubs,
            raids: agg.raids,
            totalBits: agg.totalBits,
          };

          await this.writeLine(
            jsonStream,
            `${isFirst ? "" : ",\n"}${JSON.stringify(jsonRow, null, 2)}`
          );
          isFirst = false;

          await this.writeLine(
            csvStream,
            `${agg.date.toISOString().split("T")[0]},${agg.channel?.channelName || ""},${
              agg.totalMessages
            },${agg.chatMessages},${agg.subscriptions},${agg.cheers},${agg.giftSubs},${agg.raids},${
              agg.totalBits || 0
            }\n`
          );
        }

        const last = batch[batch.length - 1];
        lastKey = { channelId: last.channelId, date: last.date };
      }

      await this.writeLine(jsonStream, "\n]");
      await this.endStream(jsonStream);
      await this.endStream(csvStream);
    } finally {
      jsonStream.destroy();
      csvStream.destroy();
    }
  }

  /**
   * 生成 README 說明檔
   */
  private async generateReadme(exportDir: string): Promise<void> {
    const readme = `# Twitch Analytics 個人資料匯出

本壓縮包包含您在 Twitch Analytics 平台上的個人資料匯出（基本資料、隱私設定、觀看與留言統計聚合）。原始聊天訊息全文等資料不在本匯出範圍內，如需取得請聯繫支援團隊。

## 檔案說明

### json/ 目錄
- profile.json - 您的基本資料
- watch-time-stats.json - 觀看時數記錄
- message-stats.json - 留言與互動統計
- lifetime-stats.json - 全時段統計聚合
- privacy-settings.json - 您的隱私設定
- privacy-audit-log.json - 隱私操作審計記錄（含 IP 與瀏覽器資訊）
- follows.json - 追蹤頻道清單

### csv/ 目錄
- watch-time-daily.csv - 每日觀看時數（可用 Excel 開啟）
- messages-daily.csv - 每日留言統計（可用 Excel 開啟）

## 資料使用說明

這些資料是根據 GDPR 及相關隱私法規的「資料可攜權」條款提供給您的。
您可以自由使用這些資料，或將其匯入其他服務。

## 問題回報

如有任何問題，請聯繫我們的支援團隊。

匯出時間: ${new Date().toISOString()}
`;
    await fs.promises.writeFile(path.join(exportDir, "README.txt"), readme);
  }

  /**
   * 建立 ZIP 壓縮檔
   */
  private createZipArchive(sourceDir: string, zipPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const output = fs.createWriteStream(zipPath);
      const archive = archiver("zip", { zlib: { level: 9 } });

      output.on("close", () => resolve());
      // pipe 不會轉送錯誤，output（WriteStream）本來沒有
      // error 監聽器；磁碟滿（ENOSPC）或權限錯誤時會變成 uncaught exception，
      // 或讓 Promise 永遠不結束。
      output.on("error", (err) => reject(err));
      archive.on("error", (err) => {
        // 先關掉還開著的檔案描述子，再 reject，避免 unlink 時檔案還被佔用。
        output.destroy();
        reject(err);
      });

      archive.pipe(output);
      archive.directory(sourceDir, false);
      // XJ：finalize 回 Promise，reject 若不接只剩 unhandledRejection、
      // 本 Promise 靠 error 事件才結束；直接轉 reject（error 事件先到
      // 也只 settle 一次，destroy 仍由 error handler 負責）。
      archive.finalize().catch(reject);
    });
  }

  /**
   * 入列失敗（佇列滿或連線錯誤）時把匯出標 failed，不能留 processing
   * 讓使用者一直等（ZX 自 viewer-privacy.controller 移入；AAB 補狀態
   * 條件與原因文案）。updateMany 只認 processing（queued=true 只來自
   * 新建的 processing，pending 無寫入處不納入）：並行寫入的
   * completed（入列其實成功且已完成）/expired（清除訊息）/failed
   * （worker 最後嘗試失敗）與刪帳刪列都不覆寫，count=0 記 warn 後
   * resolve、呼叫端照回 503。DB 錯誤仍 throw 由呼叫端回 500——回
   * 503 的「稍後再試」會誤導（下次 POST 拿到同一筆 processing，
   * 最久卡到 2 小時回收），也不加重試（剛建 job 成功、立刻標記
   * 失敗的機率低，回收可兜底）。
   */
  async markExportJobEnqueueFailed(input: {
    jobId: string;
    reason: ExportEnqueueFailureReason;
  }): Promise<void> {
    const updated = await prisma.exportJob.updateMany({
      where: { id: input.jobId, status: ExportJobStatus.PROCESSING },
      data: {
        status: ExportJobStatus.FAILED,
        errorMessage: EXPORT_ENQUEUE_FAILED_MESSAGES[input.reason],
      },
    });
    if (updated.count === 0) {
      logger.warn(
        "DataExport",
        `匯出工作 ${input.jobId} 入列失敗標記未更新任何列（狀態已非 processing 或列已刪除）`
      );
    }
  }

  /**
   * 下載時檔案已遺失：標 expired 並清 downloadPath（ZX 自
   * viewer-privacy.controller 移入；AAB 補狀態條件）。updateMany 帶
   * 擁有者與 completed 條件（呼叫端已驗 completed+downloadPath，
   * 不需再加 downloadPath 條件）：並行清除訊息/清理已標 expired 時
   * 不覆寫其 errorMessage，刪帳 tx 並行刪列時 count=0 不丟 P2025、
   * 安靜 resolve；物件參數防 jobId/viewerId 兩個 string 傳反
   * （傳反也只會 count=0 靜默）。
   */
  async markExportJobFileMissing(input: { jobId: string; viewerId: string }): Promise<void> {
    await prisma.exportJob.updateMany({
      where: { id: input.jobId, viewerId: input.viewerId, status: ExportJobStatus.COMPLETED },
      data: {
        status: ExportJobStatus.EXPIRED,
        downloadPath: null,
        errorMessage: "匯出檔案已遺失，請重新匯出",
      },
    });
  }

  /**
   * 獲取匯出任務狀態
   */
  async getExportJob(jobId: string): Promise<ExportJob | null> {
    return prisma.exportJob.findUnique({
      where: { id: jobId },
    });
  }

  /**
   * 獲取觀眾最近的匯出任務
   */
  async getRecentExportJobs(viewerId: string): Promise<ExportJob[]> {
    return prisma.exportJob.findMany({
      where: { viewerId },
      orderBy: { createdAt: "desc" },
      take: 5,
    });
  }

  /**
   * 清理過期的匯出檔案
   */
  async cleanupExpiredExports(): Promise<number> {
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
    const expiredJobIds = expiredJobs.map((job) => job.id);

    const deleteResults = await Promise.allSettled(
      expiredJobs
        .map((job) => job.downloadPath)
        .filter((downloadPath): downloadPath is string => Boolean(downloadPath))
        .map(async (downloadPath) => {
          const exists = await pathExists(downloadPath);
          if (!exists) {
            return false;
          }

          await fs.promises.unlink(downloadPath);
          return true;
        })
    );

    for (const result of deleteResults) {
      if (result.status === "fulfilled" && result.value) {
        cleaned++;
      } else if (result.status === "rejected") {
        logger.error("DataExport", "清理匯出檔案失敗", result.reason);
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
    cleaned += await this.sweepOrphanExportZips(now);
    // 匯出中途 process 被 kill 會留下含個資明文的暫存目錄。
    cleaned += await this.sweepStaleExportTempDirs(now);

    if (cleaned > 0) {
      logger.info("DataExport", `已清理 ${cleaned} 個過期的匯出檔案`);
    }

    return cleaned;
  }

  /**
   * 掃描 EXPORT_DIR，刪除超過有效期的孤兒匯出 ZIP（DB 裡沒有對應 row、
   * 或 row 的 downloadPath 已經不在了）。失敗只 log，不影響呼叫端。
   */
  private async sweepOrphanExportZips(now: Date): Promise<number> {
    const cutoffMs = now.getTime() - (EXPORT_EXPIRY_HOURS + 1) * 60 * 60 * 1000;
    let swept = 0;
    let fileNames: string[];
    try {
      fileNames = await fs.promises.readdir(EXPORT_DIR);
    } catch (error) {
      logger.error("DataExport", "掃描匯出目錄失敗", error);
      return 0;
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
        logger.error("DataExport", `清理孤兒匯出檔案失敗（${filePath}）`, error);
      }
    }

    return swept;
  }

  /** EXPORT_DIR 下以匯出前綴開頭、非 .zip 的項目（暫存目錄候選）。 */
  private async listExportTempDirCandidates(): Promise<string[]> {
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
  async sweepStaleExportTempDirs(now: Date = new Date()): Promise<number> {
    const cutoffMs = now.getTime() - STALE_PROCESSING_JOB_TTL_MS;
    const dirNames = await this.listExportTempDirCandidates();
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
  async removeExportTempDirsForJobs(jobIds: string[]): Promise<number> {
    if (jobIds.length === 0) {
      return 0;
    }
    const dirNames = await this.listExportTempDirCandidates();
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
}

// 匯出單例
export const dataExportService = new DataExportService();
