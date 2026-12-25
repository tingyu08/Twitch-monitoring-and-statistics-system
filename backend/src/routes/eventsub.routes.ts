/**
 * EventSub Routes
 *
 * 第 6 輪審查 UE（code review 缺點：EventSub 新舊並存）：舊版手寫
 * POST /eventsub/callback（eventsub.service/middleware）已刪除——現行訂閱全由
 * Twurple EventSubMiddleware 建立、打 /api/eventsub/event/:id，舊 handler 在
 * production 不是 fallback（online/offline 被略過、channel.update 還繞過
 * SESSION_WRITE_AUTHORITY）。若 Twitch 端仍有指向舊 callback 的殘留訂閱，
 * 會收到 404 並最終被撤銷，不影響 Twurple 訂閱。
 * 本檔只保留管理員狀態端點。
 */

import { Router, Request, Response } from "express";
import { twurpleEventSubService } from "../services/twurple-eventsub.service";
import { noCache } from "../middlewares/cache-control.middleware";
import { requireAdmin, requireAuth } from "../modules/auth/auth.middleware";
import { readEnv } from "../config/env-schema";

const router = Router();

/**
 * GET /eventsub/status
 * 檢查 EventSub 服務狀態
 *
 * 第 3 輪審查 L2：以前匿名就能看 EventSub 狀態與 EVENTSUB_CALLBACK_URL。
 * 與 /api/health/detailed 相同模式：必須登入且為管理員。
 */
// QE：管理資料不進瀏覽器快取
router.get(
  "/status",
  requireAuth(["streamer"]),
  requireAdmin,
  noCache,
  (_req: Request, res: Response) => {
    const status = twurpleEventSubService.getStatus();
    res.json({
      ...status,
      enabled: readEnv("EVENTSUB_ENABLED"),
      callbackUrl: process.env.EVENTSUB_CALLBACK_URL,
    });
  }
);

export const eventSubRoutes = router;
