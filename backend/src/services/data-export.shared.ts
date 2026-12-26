/**
 * Data Export 共用常數、型別與串流寫檔工具（AEF 自 data-export.service 拆出）。
 */
import * as fs from "fs";
import { once } from "events";
import type { ExportJob } from "@prisma/client";
import { readEnv } from "../config/env-schema";
import { logger } from "../utils/logger";

// 匯出檔案存放目錄
export const EXPORT_DIR = readEnv("EXPORT_STORAGE_PATH");
// 匯出檔案有效期（小時）
export const EXPORT_EXPIRY_HOURS = readEnv("EXPORT_EXPIRY_HOURS");
// processing 卡住多久才算逾時可回收。正常匯出幾分鐘
// 就完成，2 小時很安全；memory-adapter 模式下重啟後沒有 worker 會再碰
// 舊 job，靠這個在建立新匯出時釋放位置。
export const STALE_PROCESSING_JOB_TTL_MS = readEnv("EXPORT_STALE_PROCESSING_JOB_TTL_MS");
// errorMessage 會經 API 回給使用者，只存固定訊息；原始錯誤只進 logger。
export const EXPORT_FAILED_USER_MESSAGE = "匯出失敗，請稍後重新匯出";
export const EXPORT_RETRYING_USER_MESSAGE = "匯出暫時失敗，系統將自動重試";
// 入列失敗原因（AAB）：佇列滿與連線/入列錯誤文案分開，errorMessage
// 會經 getExportStatus 回給使用者，只存固定文案、原始錯誤只進 logger。
export type ExportEnqueueFailureReason = "queue-full" | "enqueue-error";
export const EXPORT_ENQUEUE_FAILED_MESSAGES: Record<ExportEnqueueFailureReason, string> = {
  "queue-full": "匯出系統繁忙，請稍後重新匯出",
  "enqueue-error": "匯出任務未能啟動，請稍後重新匯出",
};
export const EXPORT_NAME_PREFIX = "viewer-data-export-";

export interface ExportJobResult {
  success: boolean;
  message: string;
  job?: ExportJob;
  downloadPath?: string;
  queued?: boolean;
}

// 匯出資料類型定義
export interface ExportViewerData {
  id: string;
  twitchUserId: string;
  displayName: string | null;
  avatarUrl: string | null;
  isAnonymized: boolean;
  anonymizedAt: Date | null;
  collectionPaused: boolean;
  consentedAt: Date | null;
  consentVersion: number | null;
  deletedAt: Date | null;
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
export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Prisma P2025：要更新/刪除的記錄不存在（列在操作期間被刪掉）。 */
export function isRecordNotFoundError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2025";
}

/**
 * 盡力刪除檔案（失敗只 log，不丟錯）。AET（#75）：直接 unlink，
 * 只有 ENOENT 算不存在——舊 pathExists 把 EACCES 也當不存在，
 * 檔案沒刪、沒紀錄、路徑還被清掉。log 只記 errno 不記路徑
 * （檔名含 viewerId 前綴）。
 */
export async function unlinkBestEffort(filePath: string): Promise<boolean> {
  try {
    await fs.promises.unlink(filePath);
    return true;
  } catch (error) {
    const errno = (error as NodeJS.ErrnoException | null)?.code;
    if (errno === "ENOENT") {
      return false;
    }
    logger.error("DataExport", `刪除匯出檔案失敗（errorCode：${errno ?? "unknown"}）`);
    return false;
  }
}

/** 匯出串流寫檔器：error 必須掛 listener，否則磁碟滿等錯誤變 uncaughtException。 */
export class ExportStreamWriter {
  // 匯出寫檔 stream 必須掛 error listener，否則磁碟滿
  // 等錯誤變成 uncaughtException，整個 process graceful shutdown。
  private readonly streamErrors = new WeakMap<fs.WriteStream, Error>();

  create(filePath: string): fs.WriteStream {
    const stream = fs.createWriteStream(filePath, { encoding: "utf8" });
    stream.on("error", (error) => {
      this.streamErrors.set(stream, error);
    });
    return stream;
  }

  async writeLine(stream: fs.WriteStream, content: string): Promise<void> {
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

  async end(stream: fs.WriteStream): Promise<void> {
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
}

/**
 * 匯出檔案清單（AEF，rescore-2 #30）：README 由此生成、測試以此鎖定
 * 實際產出集合，避免文件與實作漂移。optional = 無該資料時不產生
 * （目前只有 privacy-settings：無 consent 列時缺席，既有行為）。
 * 刻意不匯出的資料與理由寫在 README 生成處（data-export.archive）。
 */
export const EXPORT_FILE_MANIFEST = [
  { path: "json/profile.json", description: "您的基本資料" },
  {
    path: "json/privacy-settings.json",
    description: "您的隱私設定（無設定記錄時不產生此檔）",
    optional: true,
  },
  { path: "json/privacy-audit-log.json", description: "隱私操作審計記錄（含 IP 與瀏覽器資訊）" },
  { path: "json/follows.json", description: "追蹤頻道清單（觀眾與實況主身分）" },
  { path: "json/cheer-events.json", description: "您送出的 Cheer（Bits）記錄" },
  { path: "json/lifetime-stats.json", description: "各頻道全時段統計聚合" },
  { path: "json/watch-time-stats.json", description: "每日觀看時數" },
  { path: "json/message-stats.json", description: "每日留言與互動統計" },
  {
    path: "json/message-events.json",
    description: "逐則互動事件記錄（頻道/類型/時間/Bits；本平台不儲存聊天內文）",
  },
  { path: "json/extension-heartbeats.json", description: "瀏覽器擴充功能回報的觀看段落" },
  { path: "json/dashboard-layouts.json", description: "您自訂的儀表板版面" },
  { path: "json/channel-summaries.json", description: "各頻道觀看摘要" },
  {
    path: "json/account-records.json",
    description: "帳號相關記錄（刪除申請、匯出歷史、登入工作階段與授權狀態等）",
  },
  { path: "json/streamer.json", description: "實況主身分資料（無實況主記錄時內容為 null）" },
  { path: "json/stream-sessions.json", description: "您頻道的直播場次" },
  { path: "csv/watch-time-daily.csv", description: "每日觀看時數（可用 Excel 開啟）" },
  { path: "csv/messages-daily.csv", description: "每日留言統計（可用 Excel 開啟）" },
  { path: "README.txt", description: "本說明檔" },
] as const;
