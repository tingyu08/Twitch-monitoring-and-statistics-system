import { rateLimitBody, sendError } from "../../utils/error-response";
import { Router } from "express";
import type { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { ViewerController } from "./viewer.controller";
import { requireAuth } from "../auth/auth.middleware";
import { getApiRateLimitKey } from "../auth/auth-rate-limit";
import { createRateLimitStore } from "../../utils/rate-limit-store";
import { validateRequest } from "../../middlewares/validate.middleware";
import * as schemas from "./viewer.schema";

import { ViewerMessageStatsController } from "./viewer-message-stats.controller";
import { ViewerPrivacyController } from "./viewer-privacy.controller";
import { chatListenerManager } from "../../services/chat-listener-manager";
import type { AuthRequest } from "../auth/auth.middleware";
import { logger } from "../../utils/logger";
import { prisma } from "../../db/prisma";
import { noCache } from "../../middlewares/cache-control.middleware";
import { isValidChannelId } from "../../utils/channel-id";

const controller = new ViewerController();
const messageStatsController = new ViewerMessageStatsController();
const privacyController = new ViewerPrivacyController();
import { viewerLifetimeStatsController } from "./viewer-lifetime-stats.controller";
import { dashboardLayoutController } from "./dashboard-layout.controller";

const viewerApiRoutes = Router();

// 凡帶 :channelId 的路由（stats / channel-detail / message-stats /
// lifetime-stats / dashboard-layout / privacy/messages）先驗證格式，任意值不再
// 回 200 假零資料並寫入快取 key / tag。pattern 同 WebSocket 房間與公開 streamer 端點；
// DB uuid 符合此 pattern，既有 uuid Zod schema（privacy/messages）照常在後面再驗。
viewerApiRoutes.param("channelId", (_req, res, next, value: unknown) => {
  if (!isValidChannelId(value)) {
    sendError(res, 400, "BAD_REQUEST", "Invalid channelId");
    return;
  }
  next();
});
viewerApiRoutes.post(
  "/consent",
  requireAuth(["viewer"]),
  validateRequest(schemas.consentSchema),
  controller.consent
);

viewerApiRoutes.get(
  "/stats/:channelId",
  requireAuth(["viewer"]),
  noCache, // 個人資料不可 public 快取
  validateRequest(schemas.channelStatsQuerySchema), // ZK：?day=7 不再靜默用 30 天
  controller.getChannelStats
);

// P0 BFF Endpoint: 聚合詳細頁所有資料
viewerApiRoutes.get(
  "/channel-detail/:channelId",
  requireAuth(["viewer"]),
  noCache, // 個人資料不可 public 快取（BFF 聚合端點）
  validateRequest(schemas.channelStatsQuerySchema), // ZK
  controller.getChannelDetailAll
);

// New Interaction Stats Route
viewerApiRoutes.get(
  "/:viewerId/channels/:channelId/message-stats",
  requireAuth(["viewer"]),
  noCache, // 個人資料不可 public 快取
  validateRequest(schemas.messageStatsQuerySchema), // ZK：?startdate 誤拼不再靜默預設範圍
  messageStatsController.getMessageStats
);

// /channels 是儀表板 20 秒輪詢端點，已從共用 apiLimiter 跳過
// （utils/rate-limit-store.ts 的 shouldSkipApiRateLimit），改用專屬 limiter：
// 以 viewer session 為 key（同 apiLimiter，匿名退回 IP），每分鐘 20 次。
// 單分頁輪詢 3 次/分，可容納約 5 個分頁加上可見性 / socket 重連的手動刷新。
export const viewerChannelsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: process.env.NODE_ENV === "development" ? 200 : 20,
  message: rateLimitBody("Too many requests, please try again later."),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: getApiRateLimitKey,
  store: createRateLimitStore("rl:viewer:channels:"),
});

viewerApiRoutes.get(
  "/channels",
  viewerChannelsLimiter,
  requireAuth(["viewer"]),
  noCache, // 個人資料不可 public 快取
  controller.getChannels
);

// Privacy Control Routes (Legacy)
viewerApiRoutes.get(
  "/privacy/settings",
  requireAuth(["viewer"]),
  noCache, // P2 優化：隱私資料不快取
  privacyController.getPrivacySettings.bind(privacyController)
);

viewerApiRoutes.put(
  "/privacy/settings",
  requireAuth(["viewer"]),
  validateRequest(schemas.updatePrivacySettingsSchema),
  noCache, // P2 優化：隱私資料不快取
  privacyController.updatePrivacySettings.bind(privacyController)
);

viewerApiRoutes.get(
  "/privacy/data-summary",
  requireAuth(["viewer"]),
  noCache, // P2 優化：隱私資料不快取
  privacyController.getDataSummary.bind(privacyController)
);

// Express 非嚴格比對尾斜線，DELETE /privacy/messages/
// （channelId 為空字串的誤用）以前會進 clearAllMessages 刪光全部。
// 這條不可逆路由只接受無尾斜線的精確路徑。
const rejectTrailingSlash = (req: Request, res: Response, next: NextFunction) => {
  if (req.path.length > 1 && req.path.endsWith("/")) {
    sendError(res, 400, "BAD_REQUEST", "Invalid path: trailing slash");
    return;
  }
  next();
};

viewerApiRoutes.delete(
  "/privacy/messages",
  requireAuth(["viewer"]),
  rejectTrailingSlash,
  validateRequest(schemas.clearAllMessagesSchema),
  privacyController.clearAllMessages.bind(privacyController)
);

viewerApiRoutes.delete(
  "/privacy/messages/:channelId",
  requireAuth(["viewer"]),
  validateRequest(schemas.clearChannelMessagesSchema),
  privacyController.clearChannelMessages.bind(privacyController)
);

// Story 2.5: Privacy Consent Routes (Fine-grained)
viewerApiRoutes.get(
  "/pref/status",
  requireAuth(["viewer"]),
  noCache, // 私人資料不可進瀏覽器快取
  privacyController.getConsentSettings.bind(privacyController)
);

viewerApiRoutes.patch(
  "/pref/status",
  requireAuth(["viewer"]),
  validateRequest(schemas.updateConsentSettingsSchema),
  privacyController.updateConsentSettings.bind(privacyController)
);

viewerApiRoutes.post(
  "/pref/opt-all",
  requireAuth(["viewer"]),
  validateRequest(schemas.acceptAllConsentSchema),
  privacyController.acceptAllConsent.bind(privacyController)
);

// Story 2.5: Data Export Routes
viewerApiRoutes.post(
  "/privacy/export",
  requireAuth(["viewer"]),
  validateRequest(schemas.requestExportSchema),
  privacyController.requestExport.bind(privacyController)
);

viewerApiRoutes.get(
  "/privacy/export/:jobId",
  noCache,
  requireAuth(["viewer"]),
  validateRequest(schemas.getExportStatusSchema),
  privacyController.getExportStatus.bind(privacyController)
);

viewerApiRoutes.get(
  "/privacy/export/:jobId/download",
  noCache,
  requireAuth(["viewer"]),
  validateRequest(schemas.getExportStatusSchema), // 與 status 一致驗 uuid
  privacyController.downloadExport.bind(privacyController)
);

// Story 2.5: Account Deletion Routes
viewerApiRoutes.post(
  "/privacy/delete-account",
  requireAuth(["viewer"]),
  validateRequest(schemas.deleteAccountSchema),
  privacyController.requestDeleteAccount.bind(privacyController)
);

viewerApiRoutes.post(
  "/privacy/cancel-deletion",
  requireAuth(["viewer"]),
  validateRequest(schemas.cancelDeletionSchema),
  privacyController.cancelDeletion.bind(privacyController)
);

viewerApiRoutes.get(
  "/privacy/deletion-status",
  requireAuth(["viewer"]),
  noCache, // 私人資料不可進瀏覽器快取
  privacyController.getDeletionStatus.bind(privacyController)
);

// Lifetime Stats Routes
viewerApiRoutes.get(
  "/:viewerId/channels/:channelId/lifetime-stats",
  requireAuth(["viewer"]),
  noCache, // 私人統計不可進瀏覽器快取
  viewerLifetimeStatsController.getLifetimeStats
);

// Dashboard Layout Routes
viewerApiRoutes.post(
  "/dashboard-layout",
  requireAuth(["viewer"]),
  validateRequest(schemas.saveDashboardLayoutSchema),
  dashboardLayoutController.saveLayout
);

viewerApiRoutes.get(
  "/dashboard-layout/:channelId",
  requireAuth(["viewer"]),
  noCache, // 私人資料不可進瀏覽器快取
  validateRequest(schemas.getDashboardLayoutSchema),
  dashboardLayoutController.getLayout
);

viewerApiRoutes.delete(
  "/dashboard-layout/:channelId",
  requireAuth(["viewer"]),
  validateRequest(schemas.deleteDashboardLayoutSchema), // ZK：uuid 驗證同 GET，另擋 query/body 誤用
  dashboardLayoutController.resetLayout
);

// 每請求最多以高優先級（10）新加入的頻道數（= dashboard 每頁頻道數
// CHANNELS_PER_PAGE，frontend/src/app/[locale]/dashboard/viewer/page.tsx:26）。
// 超過者以預設優先級（1）加入；已在監聽者不計入、也不覆寫其優先級。
// K 算「嘗試加入」的次數（不論成功與否），才能真正限制 JOIN 成本。
// 注意：前端 httpClient 預設 15 秒 timeout，setListenChannels 已覆寫為
// 90 秒：依序 JOIN 受 Twitch 速率限制（約 20 個/11 秒），且單一
// 頻道 join 上限即 15 秒，15 秒預設值會在後端仍處理時先中止、還原
// 去重 key 並重送整份清單。90 秒涵蓋上限 80 個頻道的排隊時間。
const LISTEN_CHANNELS_HIGH_PRIORITY_COUNT = 24;

/** 頻道名稱正規化，須與 chat-listener-manager 一致（小寫、去 # 前綴）。 */
function normalizeListenChannelName(channelName: string): string {
  return channelName.toLowerCase().replace(/^#/, "");
}

// 設定監聽頻道（前端分頁換頁時調用）
viewerApiRoutes.post(
  "/listen-channels",
  requireAuth(["viewer"]),
  validateRequest(schemas.listenChannelsSchema),
  async (req: AuthRequest, res) => {
    try {
      const viewerId = req.user?.viewerId;
      if (!viewerId) {
        return sendError(res, 401, "UNAUTHORIZED", "Not authenticated");
      }

      const { channels } = req.body as {
        channels: Array<{ channelName: string; isLive: boolean }>;
      };

      if (!channels || !Array.isArray(channels)) {
        return sendError(res, 400, "BAD_REQUEST", "channels array is required");
      }

      // 客戶端 isLive 不可信，一律以 DB 為準。
      // 只保留「使用者有追蹤且 DB 顯示開台中」的頻道，避免任意用戶讓 bot
      // 加入任意頻道、擠掉其他人的監聽名額。
      const requestedNames = Array.from(
        new Set(
          channels
            .map((ch) => normalizeListenChannelName(ch.channelName))
            .filter((name) => name.length > 0)
        )
      );
      const follows = await prisma.userFollow.findMany({
        where: { userId: viewerId, userType: "viewer" },
        select: { channel: { select: { channelName: true, isLive: true } } },
      });
      const eligibleNames = new Set(
        follows
          .filter((follow) => follow.channel?.isLive)
          .map((follow) => normalizeListenChannelName(follow.channel.channelName))
      );
      const toListen = requestedNames.filter((name) => eligibleNames.has(name));
      const skippedNotEligible = requestedNames.length - toListen.length;

      // 已在監聽者不計入 K，也不傳 priority（requestListen 會直接覆寫原有
      // 優先級；排在 K 之後的已監聽頻道若被降級，接著就可能被驅逐）。
      // 已在監聽者狀態不一致時 requestListen 內部會重新 JOIN，不算在 K 裡。
      const alreadyListening = new Set(
        chatListenerManager.getChannels().map((info) => info.channelName)
      );

      // 依序呼叫（不用 Promise.all）：requestListen 先同步檢查容量、await
      // joinChannel 後才登記；並行送出時每個檢查都看不到彼此的加入，容量
      // 上限會被完全繞過。依序也能配合 Twitch 的 JOIN 速率限制。
      const listening: string[] = [];
      let newJoinAttempts = 0;
      let skippedCapacity = 0;
      for (const channelName of toListen) {
        const isNew = !alreadyListening.has(channelName);
        const options = isNew
          ? {
              isLive: true,
              priority: newJoinAttempts < LISTEN_CHANNELS_HIGH_PRIORITY_COUNT ? 10 : 1,
            }
          : { isLive: true };
        if (isNew) {
          newJoinAttempts += 1;
        }
        const ok = await chatListenerManager.requestListen(channelName, options);
        if (ok) {
          listening.push(channelName);
        } else if (isNew) {
          skippedCapacity += 1;
        }
      }

      const skippedNotes: string[] = [];
      if (skippedNotEligible > 0) {
        skippedNotes.push(`已略過 ${skippedNotEligible} 個未追蹤或未開台的頻道`);
      }
      if (skippedCapacity > 0) {
        skippedNotes.push(`${skippedCapacity} 個因容量不足未能加入`);
      }

      return res.json({
        success: true,
        message:
          `正在監聽 ${listening.length}/${toListen.length} 個開台頻道` +
          (skippedNotes.length > 0 ? `（${skippedNotes.join("，")}）` : ""),
        listening,
      });
    } catch (error) {
      logger.error("ViewerAPI", "Error setting listen channels:", error);
      return sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
    }
  }
);

export { viewerApiRoutes };
