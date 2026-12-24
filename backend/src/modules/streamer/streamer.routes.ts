import { Router } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth, type AuthRequest } from "../auth/auth.middleware";
import { RATE_LIMITS } from "../../config/revenue.config";
import { createRateLimitStore } from "../../utils/rate-limit-store";
import { isValidChannelId } from "../../utils/channel-id";
import {
  getSummaryHandler,
  getStreamerSummaryByIdHandler,
  getTimeSeriesHandler,
  getHeatmapHandler,
  getSubscriptionTrendHandler,
  syncSubscriptionsHandler,
} from "./streamer.controller";
import {
  getGameStatsHandler,
  getVideosHandler,
  getClipsHandler,
  getPublicVideosHandler,
  getPublicClipsHandler,
  getPublicGameStatsHandler,
  getPublicViewerTrendsHandler,
  getPublicStreamHourlyHandler,
} from "./streamer-stats.controller";
import streamerSettingsRoutes from "./streamer-settings.routes";
import revenueRoutes from "./revenue.routes";
import { staticDataCache, dynamicCache, noCache } from "../../middlewares/cache-control.middleware";

const router = Router();

/**
 * 第 3 輪審查 L5：手動同步訂閱的專屬 limiter。key 用 streamerId（照
 * revenue.routes.ts 的 getStreamerKey，登入後才能打的端點按使用者計數
 * 才合理）；次數共用 RATE_LIMITS.SYNC（5 分鐘 3 次），與 /revenue/sync
 * 一致。注意：/revenue/sync 的 limiter 沒有傳 store（in-memory），兩個
 * 端點的計數目前不共用——既有限制，輪流打兩個端點仍可繞過，記錄在此，
 * 這輪不改 revenue.routes.ts。
 */
const getStreamerKey = (
  req: Parameters<typeof rateLimit>[0] extends { keyGenerator?: (req: infer R) => string }
    ? R
    : never
) => {
  const authReq = req as AuthRequest;
  return authReq.user?.streamerId || "unknown";
};

const syncSubscriptionsLimiter = rateLimit({
  windowMs: RATE_LIMITS.SYNC.windowMs,
  max: RATE_LIMITS.SYNC.max,
  keyGenerator: getStreamerKey,
  message: { error: "Too many sync requests, please wait 5 minutes" },
  standardHeaders: true,
  legacyHeaders: false,
  store: createRateLimitStore("rl:sync-subs:"),
});

// Epic 4: 實況設定與模板管理路由
router.use("/", streamerSettingsRoutes);

// Epic 4: 收益分析路由
router.use("/revenue", revenueRoutes);

// GET /api/streamer/me/summary?range=30d - 查詢自己的統計
router.get(
  "/me/summary",
  requireAuth(),
  noCache, // 第 6 輪審查 DA：私人統計不可進瀏覽器快取（同機換帳號會看到上一位資料）
  getSummaryHandler
);

// GET /api/streamer/me/time-series?range=30d&granularity=day - 查詢時間序列資料
router.get(
  "/me/time-series",
  requireAuth(),
  noCache, // 第 6 輪審查 DA：私人統計不可進瀏覽器快取
  getTimeSeriesHandler
);

// GET /api/streamer/me/heatmap?range=30d - 查詢 Heatmap 資料
router.get(
  "/me/heatmap",
  requireAuth(),
  noCache, // 第 6 輪審查 DA：私人統計不可進瀏覽器快取（伺服端仍有 cacheManager 快取）
  getHeatmapHandler
);

// GET /api/streamer/me/subscription-trend?range=30d - 查詢訂閱趨勢資料
router.get(
  "/me/subscription-trend",
  requireAuth(),
  noCache, // PL：私人統計不可進瀏覽器快取（同 DA）
  getSubscriptionTrendHandler
);

// GET /api/streamer/me/game-stats - 遊戲/分類統計
router.get("/me/game-stats", requireAuth(), noCache, getGameStatsHandler); // PL

// GET /api/streamer/me/videos - VOD 列表
router.get("/me/videos", requireAuth(), noCache, getVideosHandler); // PL

// GET /api/streamer/me/clips - Clips 列表
router.get("/me/clips", requireAuth(), noCache, getClipsHandler); // PL

// POST /api/streamer/me/sync-subscriptions - 手動同步訂閱數據
router.post(
  "/me/sync-subscriptions",
  requireAuth(),
  syncSubscriptionsLimiter,
  syncSubscriptionsHandler
);

// GET /api/streamer/:streamerId/summary?range=30d - 查詢指定 streamer 的統計（開發模式）
// ⚠️ 注意：這是開發/測試用的端點，生產環境應加上權限控制
if (process.env.NODE_ENV !== "production") {
  router.get("/:streamerId/summary", getStreamerSummaryByIdHandler);
}

// 第 6 輪審查 CH N2：公開端點匿名可打，任意 channelId 會產生快取 key 與 DB 查詢；
// 凡帶 :streamerId 的路由先驗證格式（與 WebSocket 房間共用同一 pattern）。
router.param("streamerId", (req, res, next, value: unknown) => {
  if (!isValidChannelId(value)) {
    res.status(400).json({ error: "Invalid channelId" });
    return;
  }
  next();
});

// Public Routes (Viewer Dashboard Access)
// P2 優化：靜態資料使用長時間快取（5 分鐘）
router.get("/:streamerId/videos", staticDataCache, getPublicVideosHandler);
router.get("/:streamerId/clips", staticDataCache, getPublicClipsHandler);
router.get("/:streamerId/game-stats", staticDataCache, getPublicGameStatsHandler);
router.get("/:streamerId/viewer-trends", staticDataCache, getPublicViewerTrendsHandler);
router.get("/:streamerId/stream-hourly", dynamicCache, getPublicStreamHourlyHandler); // 小時統計較動態，使用 10 秒快取

export const streamerRoutes = router;
