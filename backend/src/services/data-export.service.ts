/**
 * Data Export Service（facade）
 * 生成觀眾資料匯出包 (JSON + CSV + ZIP)
 *
 * Story 2.5: 觀眾隱私與授權控制
 *
 * AEF（rescore-2 #1）拆分：任務生命週期在 data-export.jobs、檔案生成在
 * data-export.files / .stats-files / .streamer、README/ZIP 在
 * data-export.archive、清理在 data-export.cleanup、共用常數/型別/串流
 * 寫檔在 data-export.shared。本檔保留公開 API 與既有 private 方法名
 * （委派 wrapper），呼叫端與測試 spy 零修改；initialized 與串流寫檔器
 * 為實例狀態，留在 facade。
 */

import { prisma } from "../db/prisma";
import type { ExportJob } from "@prisma/client";
import * as fs from "fs";
import * as path from "path";
import {
  EXPORT_DIR,
  EXPORT_NAME_PREFIX,
  ExportStreamWriter,
  pathExists,
  unlinkBestEffort,
  type ExportEnqueueFailureReason,
  type ExportJobResult,
  type ExportViewerData,
} from "./data-export.shared";
import * as jobs from "./data-export.jobs";
import * as files from "./data-export.files";
import * as statsFiles from "./data-export.stats-files";
import * as streamerFiles from "./data-export.streamer";
import * as archive from "./data-export.archive";
import * as cleanup from "./data-export.cleanup";

export type { ExportEnqueueFailureReason, ExportJobResult };
export { EXPORT_FILE_MANIFEST } from "./data-export.shared";

export class DataExportService {
  private initialized = false;
  private readonly writer = new ExportStreamWriter();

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
    await this.ensureExportDir();
    return jobs.createExportJob(viewerId);
  }

  /**
   * @param options.isFinalAttempt 佇列會自動重試；只有最後一次
   *   嘗試失敗才標 failed，中間失敗維持 processing。直接呼叫
   *   （無佇列重試）時預設為 true。generateExport 以箭頭函式注入，
   *   讓測試 spy 攔得到（AEF 辯論）。
   */
  async processExportJob(jobId: string, options: { isFinalAttempt?: boolean } = {}): Promise<void> {
    return jobs.processExportJob(
      jobId,
      (viewerId, id) => this.generateExport(viewerId, id),
      options
    );
  }

  /**
   * 生成匯出資料並打包成 ZIP。檔案清單見 EXPORT_FILE_MANIFEST
   * （AEF #30 補齊：逐則事件、心跳、版面、摘要、帳號記錄、實況主側）。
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
      await this.generateFollowsJson(exportDir, viewerId, viewer.twitchUserId);
      await this.generateCheerEventsJson(exportDir, viewer.twitchUserId);
      await this.generateDashboardLayoutsJson(exportDir, viewerId);
      await this.generateChannelSummariesJson(exportDir, viewerId);
      await this.generateAccountRecordsJson(exportDir, viewerId, viewer.twitchUserId);
      await this.generateStreamerJson(exportDir, viewer.twitchUserId);
      await this.generateStreamSessionsJson(exportDir, viewer.twitchUserId);

      await this.generateDailyStatsFiles(exportDir, viewerId);
      await this.generateMessageAggFiles(exportDir, viewerId);
      await this.generateMessageEventsJson(exportDir, viewerId);
      await this.generateExtensionHeartbeatsJson(exportDir, viewerId);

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

  private async generateJsonFiles(
    exportDir: string,
    data: { viewer: ExportViewerData }
  ): Promise<void> {
    return files.generateJsonFiles(exportDir, data);
  }

  private async generateAuditLogJson(exportDir: string, viewerId: string): Promise<void> {
    return files.generateAuditLogJson(exportDir, viewerId);
  }

  private async generateFollowsJson(
    exportDir: string,
    viewerId: string,
    twitchUserId: string | null
  ): Promise<void> {
    return files.generateFollowsJson(exportDir, viewerId, twitchUserId);
  }

  private async generateCheerEventsJson(
    exportDir: string,
    twitchUserId: string | null
  ): Promise<void> {
    return files.generateCheerEventsJson(exportDir, twitchUserId);
  }

  private async generateLifetimeStatsJson(exportDir: string, viewerId: string): Promise<void> {
    return files.generateLifetimeStatsJson(exportDir, viewerId, this.writer);
  }

  private async generateDashboardLayoutsJson(exportDir: string, viewerId: string): Promise<void> {
    return files.generateDashboardLayoutsJson(exportDir, viewerId);
  }

  private async generateChannelSummariesJson(exportDir: string, viewerId: string): Promise<void> {
    return files.generateChannelSummariesJson(exportDir, viewerId);
  }

  private async generateAccountRecordsJson(
    exportDir: string,
    viewerId: string,
    twitchUserId: string | null
  ): Promise<void> {
    return files.generateAccountRecordsJson(exportDir, viewerId, twitchUserId);
  }

  private async generateStreamerJson(
    exportDir: string,
    twitchUserId: string | null
  ): Promise<void> {
    return streamerFiles.generateStreamerJson(exportDir, twitchUserId);
  }

  private async generateStreamSessionsJson(
    exportDir: string,
    twitchUserId: string | null
  ): Promise<void> {
    return streamerFiles.generateStreamSessionsJson(exportDir, twitchUserId, this.writer);
  }

  private createExportWriteStream(filePath: string): fs.WriteStream {
    return this.writer.create(filePath);
  }

  private async writeLine(stream: fs.WriteStream, content: string): Promise<void> {
    return this.writer.writeLine(stream, content);
  }

  private async endStream(stream: fs.WriteStream): Promise<void> {
    return this.writer.end(stream);
  }

  private async generateDailyStatsFiles(exportDir: string, viewerId: string): Promise<void> {
    return statsFiles.generateDailyStatsFiles(exportDir, viewerId, this.writer);
  }

  private async generateMessageAggFiles(exportDir: string, viewerId: string): Promise<void> {
    return statsFiles.generateMessageAggFiles(exportDir, viewerId, this.writer);
  }

  private async generateMessageEventsJson(exportDir: string, viewerId: string): Promise<void> {
    return statsFiles.generateMessageEventsJson(exportDir, viewerId, this.writer);
  }

  private async generateExtensionHeartbeatsJson(
    exportDir: string,
    viewerId: string
  ): Promise<void> {
    return statsFiles.generateExtensionHeartbeatsJson(exportDir, viewerId, this.writer);
  }

  private async generateReadme(exportDir: string): Promise<void> {
    return archive.generateReadme(exportDir);
  }

  private createZipArchive(sourceDir: string, zipPath: string): Promise<void> {
    return archive.createZipArchive(sourceDir, zipPath);
  }

  /** 入列失敗標記（ZX/AAB 語意詳見 data-export.jobs）。 */
  async markExportJobEnqueueFailed(input: {
    jobId: string;
    reason: ExportEnqueueFailureReason;
  }): Promise<void> {
    return jobs.markExportJobEnqueueFailed(input);
  }

  /** 下載時檔案遺失標記（ZX/AAB 語意詳見 data-export.jobs）。 */
  async markExportJobFileMissing(input: { jobId: string; viewerId: string }): Promise<void> {
    return jobs.markExportJobFileMissing(input);
  }

  /**
   * 獲取匯出任務狀態
   */
  async getExportJob(jobId: string): Promise<ExportJob | null> {
    return jobs.getExportJob(jobId);
  }

  /**
   * 獲取觀眾最近的匯出任務
   */
  async getRecentExportJobs(viewerId: string): Promise<ExportJob[]> {
    return jobs.getRecentExportJobs(viewerId);
  }

  /**
   * 清理過期的匯出檔案
   */
  async cleanupExpiredExports(): Promise<cleanup.ExportCleanupResult> {
    return cleanup.cleanupExpiredExports();
  }

  /** 清理逾時匯出暫存目錄（語意詳見 data-export.cleanup）。 */
  async sweepStaleExportTempDirs(now: Date = new Date()): Promise<number> {
    return cleanup.sweepStaleExportTempDirs(now);
  }

  /** 帳號刪除時清對應暫存目錄（語意詳見 data-export.cleanup）。 */
  async removeExportTempDirsForJobs(jobIds: string[]): Promise<number> {
    return cleanup.removeExportTempDirsForJobs(jobIds);
  }
}

// 匯出單例
export const dataExportService = new DataExportService();
