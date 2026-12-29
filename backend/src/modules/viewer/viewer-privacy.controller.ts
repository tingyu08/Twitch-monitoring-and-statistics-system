/**
 * Viewer Privacy Controller
 * 處理觀眾隱私相關的 API
 *
 * 觀眾隱私與授權控制 (GDPR 合規)
 */

import { Request, Response } from "express";
import {
  hasValidConsent,
  privacyConsentService,
  PRIVACY_COLLECT_FIELDS,
  type PrivacySettingsUpdate,
} from "../../services/privacy-consent.service";
import { accountDeletionService } from "../../services/account-deletion.service";
import {
  dataExportService,
  type ExportEnqueueFailureReason,
} from "../../services/data-export.service";
import { dataExportQueue } from "../../utils/data-export-queue";
import { logger } from "../../utils/logger";
import { sendError } from "../../utils/error-response";
import { getRecordField, getSingleStringValue } from "../../utils/request-values";
import { getViewerAuthSnapshotByTwitchUserId } from "../../services/viewer-auth-snapshot.service";
import { invalidateViewerAuthSnapshot } from "../../services/viewer-auth-snapshot.service";
import { viewerMessageRepository } from "../../services/viewer-message.repository";
import { triggerFollowSyncAfterConsent } from "../../services/follow-sync.service";
import * as fs from "fs";
import * as path from "path";
import { clearMessageData } from "../../services/message-clear.service";
import {
  acceptAllConsentWithAudit,
  getViewerDataSummary,
  updateCollectionPausedWithAudit,
  updateConsentWithAudit,
} from "./viewer-privacy.service";

// Helper: 從 request 獲取 viewerId
const getViewerFromRequest = async (req: Request) => {
  const twitchUserId = (req as { user?: { twitchUserId?: string } }).user?.twitchUserId;

  if (!twitchUserId) {
    return null;
  }

  return getViewerAuthSnapshotByTwitchUserId(twitchUserId);
};

export class ViewerPrivacyController {
  // data-export worker 由 server.ts 呼叫 startWorkers() 註冊，
  // import 路由／建立 controller 不啟動 worker。

  // ==================== 細粒度隱私設定 ====================

  /**
   * 獲取細粒度隱私同意設定
   * GET /api/viewer/pref/status
   */
  async getConsentSettings(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      const settings = await privacyConsentService.getAllConsentStatus(viewer.id);

      res.json({
        success: true,
        settings,
        hasConsent: hasValidConsent(viewer.consentedAt, viewer.consentVersion),
        consentGivenAt: hasValidConsent(viewer.consentedAt, viewer.consentVersion)
          ? viewer.consentedAt
          : null,
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "獲取隱私同意設定失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "獲取隱私同意設定失敗");
    }
  }

  /**
   * 更新細粒度隱私同意設定
   * PATCH /api/viewer/pref/status
   */
  async updateConsentSettings(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      const body: unknown = req.body;
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        sendError(res, 400, "BAD_REQUEST", "無效的請求內容");
        return;
      }
      const rawSettings = body as Record<string, unknown>;

      // 驗證輸入。欄位清單以 PRIVACY_COLLECT_FIELDS 為唯一
      // 來源，和 Zod schema 共用同一份；schema 已擋掉拼錯的欄位，這裡是第二
      // 道防線（viewer-privacy-full.test.ts 的 /無效的欄位/ 測試依賴它）。
      const validFields: readonly string[] = PRIVACY_COLLECT_FIELDS;

      const invalidFields = Object.keys(rawSettings).filter((key) => !validFields.includes(key));

      if (invalidFields.length > 0) {
        sendError(res, 400, "BAD_REQUEST", `無效的欄位: ${invalidFields.join(", ")}`);
        return;
      }

      const settings: PrivacySettingsUpdate = {};
      for (const field of PRIVACY_COLLECT_FIELDS) {
        const value = rawSettings[field];
        if (typeof value === "boolean") {
          settings[field] = value;
        }
      }

      const updatedConsent = await updateConsentWithAudit(viewer.id, settings, {
        ipAddress: req.ip,
        userAgent: req.get("User-Agent"),
      });

      // collectChatMessages 有變動時，讓 viewer lookup 快取
      // 立刻失效（跟 updatePrivacySettings 的做法一樣；正確性由 flush 時的
      // 資格過濾保證，快取只清得到本 instance）。
      if ("collectChatMessages" in settings) {
        viewerMessageRepository.invalidateViewerLookupCache(viewer.twitchUserId);
      }
      // 擴充功能心跳以 auth snapshot 判斷每日觀看時數是否停收，變更後
      // 必須立刻失效：重新開啟時若仍讀到舊快照，心跳會被當成停收而
      // 丟棄（extension 收到 200 即刪除，不會補送）。
      if ("collectDailyWatchTime" in settings) {
        invalidateViewerAuthSnapshot(viewer.id, viewer.twitchUserId);
      }

      // 整列回傳會外洩內部界線欄位，剔除後再回（回應形狀不變）。
      const { dailyWatchTimeResumedAt: _dailyBound, ...settingsRow } = updatedConsent;
      res.json({
        success: true,
        message: "隱私設定已更新",
        settings: settingsRow,
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "更新隱私同意設定失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "更新隱私同意設定失敗");
    }
  }

  /**
   * 接受所有隱私同意（首次登入使用）
   * POST /api/viewer/pref/opt-all
   */
  async acceptAllConsent(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      const consent = await acceptAllConsentWithAudit(viewer.id, {
        ipAddress: req.ip,
        userAgent: req.get("User-Agent"),
      });

      // 未同意者的 lookup sentinel 為 10 分鐘，同意後立刻失效
      viewerMessageRepository.invalidateViewerLookupCache(viewer.twitchUserId);
      // auth snapshot 的 consentedAt 也要失效
      invalidateViewerAuthSnapshot(viewer.id, viewer.twitchUserId);
      // 登入時因未同意略過的追蹤同步立即補跑，不等整點 cron。
      void triggerFollowSyncAfterConsent(viewer.id);

      const { dailyWatchTimeResumedAt: _dailyBound, ...consentRow } = consent;
      res.json({
        success: true,
        message: "已接受所有隱私同意",
        consent: consentRow,
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "接受隱私同意失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "接受隱私同意失敗");
    }
  }

  // ==================== 資料匯出 ====================

  /**
   * 請求資料匯出
   * POST /api/viewer/privacy/export
   */
  async requestExport(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      const result = await dataExportService.createExportJob(viewer.id);

      if (!result.success) {
        sendError(res, 400, "BAD_REQUEST", result.message);
        return;
      }

      if (!result.job?.id) {
        sendError(res, 500, "INTERNAL_ERROR", "匯出任務建立失敗");
        return;
      }

      if (result.queued) {
        // 入列連線錯誤會 throw（與 backlog 滿回 null 區分，文案
        // 依原因分開），兩者都要把匯出標 failed，不能留 processing
        // 讓使用者一直等。mark 不可放進包 add 的 try，否則標記的
        // DB 錯誤會被誤當入列錯誤。
        let failureReason: ExportEnqueueFailureReason | null = null;
        try {
          const queuedId = await dataExportQueue.add({ exportJobId: result.job.id }, 5);
          if (!queuedId) failureReason = "queue-full";
        } catch (error) {
          logger.error("ViewerPrivacy", "匯出任務入列失敗", error);
          failureReason = "enqueue-error";
        }
        if (failureReason) {
          await dataExportService.markExportJobEnqueueFailed({
            jobId: result.job.id,
            reason: failureReason,
          });
          sendError(res, 503, "SERVICE_UNAVAILABLE", "匯出系統繁忙，請稍後再試");
          return;
        }
      }

      res.json({
        success: true,
        message: result.queued ? "資料匯出任務已排入佇列" : result.message,
        jobId: result.job?.id,
        status: result.job?.status,
        expiresAt: result.job?.expiresAt,
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "請求資料匯出失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "請求資料匯出失敗");
    }
  }

  /**
   * 獲取匯出任務狀態
   * GET /api/viewer/privacy/export/:jobId
   */
  async getExportStatus(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);
      const jobId = getSingleStringValue(req.params.jobId);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      if (!jobId) {
        sendError(res, 400, "BAD_REQUEST", "jobId 為必填");
        return;
      }

      const job = await dataExportService.getExportJob(jobId);

      if (!job) {
        sendError(res, 404, "NOT_FOUND", "找不到匯出任務");
        return;
      }

      // 確認是該觀眾的任務
      if (job.viewerId !== viewer.id) {
        sendError(res, 403, "FORBIDDEN", "無權存取此匯出任務");
        return;
      }

      res.json({
        success: true,
        job: {
          id: job.id,
          status: job.status,
          createdAt: job.createdAt,
          expiresAt: job.expiresAt,
          errorMessage: job.errorMessage,
          downloadReady: job.status === "completed" && !!job.downloadPath,
        },
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "獲取匯出狀態失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "獲取匯出狀態失敗");
    }
  }

  /**
   * 下載匯出檔案
   * GET /api/viewer/privacy/export/:jobId/download
   */
  async downloadExport(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);
      const jobId = getSingleStringValue(req.params.jobId);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      if (!jobId) {
        sendError(res, 400, "BAD_REQUEST", "jobId 為必填");
        return;
      }

      const job = await dataExportService.getExportJob(jobId);

      if (!job) {
        sendError(res, 404, "NOT_FOUND", "找不到匯出任務");
        return;
      }

      if (job.viewerId !== viewer.id) {
        sendError(res, 403, "FORBIDDEN", "無權存取此匯出任務");
        return;
      }

      if (job.status === "expired") {
        sendError(res, 410, "GONE", "匯出檔案已過期");
        return;
      }
      if (job.status !== "completed" || !job.downloadPath) {
        sendError(res, 400, "BAD_REQUEST", "匯出尚未完成或檔案不存在");
        return;
      }

      // 檢查檔案是否過期
      if (job.expiresAt && new Date() > job.expiresAt) {
        sendError(res, 410, "GONE", "匯出檔案已過期");
        return;
      }

      // 檢查檔案是否存在
      if (!fs.existsSync(job.downloadPath)) {
        // updateMany 帶擁有者條件，刪帳 tx 並行刪列時不丟 P2025 變 500（移 service）
        await dataExportService.markExportJobFileMissing({ jobId: job.id, viewerId: viewer.id });
        sendError(res, 404, "NOT_FOUND", "匯出檔案不存在，請重新匯出");
        return;
      }

      // 發送檔案下載
      const fileName = path.basename(job.downloadPath);
      // existsSync 後檔案被並行刪除時回一致的 {error} 格式，不走預設錯誤處理
      res.download(job.downloadPath, fileName, (err) => {
        if (err && !res.headersSent) {
          sendError(res, 404, "NOT_FOUND", "匯出檔案不存在，請重新匯出");
        }
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "下載匯出檔案失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "下載匯出檔案失敗");
    }
  }

  // ==================== 帳號刪除 ====================

  /**
   * 請求刪除帳號
   * POST /api/viewer/privacy/delete-account
   */
  async requestDeleteAccount(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      const result = await accountDeletionService.requestDeletion(viewer.id);

      if (!result.success) {
        // scheduledAt 移入 details，統一 { error, code, details? }
        sendError(res, 400, "BAD_REQUEST", result.message, {
          scheduledAt: result.scheduledAt,
        });
        return;
      }

      res.json({
        success: true,
        message: result.message,
        scheduledAt: result.scheduledAt,
        coolingPeriodDays: 7,
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "請求刪除帳號失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "請求刪除帳號失敗");
    }
  }

  /**
   * 撤銷刪除請求
   * POST /api/viewer/privacy/cancel-deletion
   */
  async cancelDeletion(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      const result = await accountDeletionService.cancelDeletion(viewer.id);

      if (!result.success) {
        sendError(res, 400, "BAD_REQUEST", result.message);
        return;
      }

      res.json({
        success: true,
        message: result.message,
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "撤銷刪除請求失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "撤銷刪除請求失敗");
    }
  }

  /**
   * 獲取刪除請求狀態
   * GET /api/viewer/privacy/deletion-status
   */
  async getDeletionStatus(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      const deletionRequest = await accountDeletionService.getDeletionStatus(viewer.id);

      if (!deletionRequest) {
        res.json({
          hasPendingDeletion: false,
        });
        return;
      }

      // 計算剩餘天數
      const now = new Date();
      const scheduledAt = deletionRequest.executionScheduledAt;
      const remainingMs = scheduledAt.getTime() - now.getTime();
      const remainingDays = Math.ceil(remainingMs / (1000 * 60 * 60 * 24));

      res.json({
        hasPendingDeletion: deletionRequest.status === "pending",
        status: deletionRequest.status,
        requestedAt: deletionRequest.requestedAt,
        scheduledAt: deletionRequest.executionScheduledAt,
        remainingDays: remainingDays > 0 ? remainingDays : 0,
        canCancel: deletionRequest.status === "pending",
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "獲取刪除狀態失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "獲取刪除狀態失敗");
    }
  }

  // ==================== 既有功能（保留兼容性）====================

  /**
   * 更新隱私設定（暫停/恢復資料收集）
   * PUT /api/viewer/privacy/settings
   */
  async updatePrivacySettings(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      const pauseCollection: unknown = getRecordField(req.body, "pauseCollection");

      if (typeof pauseCollection !== "boolean") {
        sendError(res, 400, "BAD_REQUEST", "pauseCollection 必須是布林值");
        return;
      }

      // 暫停收集用獨立旗標，不再借用 isAnonymized
      //（舊寫法會讓暫停的使用者被誤判為「已被匿名化」，刪除請求永遠卡住）。
      await updateCollectionPausedWithAudit(viewer.id, pauseCollection, {
        ipAddress: req.ip,
        userAgent: req.get("User-Agent"),
      });

      // 讓暫停/恢復立刻生效（優化；正確性由各 ingestion 路徑 flush 時的
      // 資格過濾保證，快取只清得到本 instance）。
      invalidateViewerAuthSnapshot(viewer.id, viewer.twitchUserId);
      viewerMessageRepository.invalidateViewerLookupCache(viewer.twitchUserId);

      res.json({
        success: true,
        message: pauseCollection ? "已暫停資料收集" : "已恢復資料收集",
        pauseCollection,
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "更新隱私設定失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "更新隱私設定失敗");
    }
  }

  /**
   * 獲取當前隱私設定
   * GET /api/viewer/privacy/settings
   */
  async getPrivacySettings(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      res.json({
        pauseCollection: viewer.collectionPaused,
        consentGivenAt: hasValidConsent(viewer.consentedAt, viewer.consentVersion)
          ? viewer.consentedAt
          : null,
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "獲取隱私設定失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "獲取隱私設定失敗");
    }
  }

  /**
   * 清除所有訊息資料
   * DELETE /api/viewer/privacy/messages
   */
  async clearAllMessages(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      // 含衍生統計歸零，同一 tx 完成
      const deleted = await clearMessageData(viewer.id);

      // 刪除操作的 log 只記數量，不帶 viewer 識別資訊
      logger.info(
        "ViewerPrivacy",
        `已清除觀眾全部訊息資料: ${deleted.messages} 則訊息, ${deleted.aggregations} 筆聚合記錄`
      );

      res.json({
        success: true,
        message: "已清除所有訊息資料",
        deletedCount: {
          messages: deleted.messages,
          aggregations: deleted.aggregations,
        },
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "清除訊息資料失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "清除訊息資料失敗");
    }
  }

  /**
   * 清除特定頻道的訊息資料
   * DELETE /api/viewer/privacy/messages/:channelId
   */
  async clearChannelMessages(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);
      const channelId = getSingleStringValue(req.params.channelId);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      if (!channelId) {
        sendError(res, 400, "BAD_REQUEST", "channelId 為必填");
        return;
      }

      // 含衍生統計歸零，同一 tx 完成
      const deleted = await clearMessageData(viewer.id, channelId);

      // 刪除操作的 log 只記數量，不帶 viewer/channel 識別資訊
      logger.info(
        "ViewerPrivacy",
        `已清除觀眾單一頻道訊息資料: ${deleted.messages} 則訊息, ${deleted.aggregations} 筆聚合記錄`
      );

      res.json({
        success: true,
        message: `已清除頻道 ${channelId} 的訊息資料`,
        deletedCount: {
          messages: deleted.messages,
          aggregations: deleted.aggregations,
        },
      });
    } catch (error) {
      logger.error("ViewerPrivacy", "清除頻道訊息資料失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "清除頻道訊息資料失敗");
    }
  }

  /**
   * 獲取資料統計
   * GET /api/viewer/privacy/data-summary
   */
  async getDataSummary(req: Request, res: Response): Promise<void> {
    try {
      const viewer = await getViewerFromRequest(req);

      if (!viewer) {
        sendError(res, 401, "UNAUTHORIZED", "未授權");
        return;
      }

      // 五支循序查詢移入 service，controller 只做 HTTP 層
      res.json(await getViewerDataSummary(viewer.id));
    } catch (error) {
      logger.error("ViewerPrivacy", "獲取資料統計失敗:", error);
      sendError(res, 500, "INTERNAL_ERROR", "獲取資料統計失敗");
    }
  }
}
