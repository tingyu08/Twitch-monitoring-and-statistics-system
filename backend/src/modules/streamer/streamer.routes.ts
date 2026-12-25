import { sendError } from "../../utils/error-response";
import { Router } from "express";
import { requireAuth } from "../auth/auth.middleware";
import { isValidChannelId } from "../../utils/channel-id";
import {
  getSummaryHandler,
  getStreamerSummaryByIdHandler,
  getTimeSeriesHandler,
  getHeatmapHandler,
  getSubscriptionTrendHandler,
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
import { validateRequest } from "../../middlewares/validate.middleware";
import {
  paginationQuerySchema,
  rangeQuerySchema,
  streamHourlyQuerySchema,
  timeSeriesQuerySchema,
} from "./streamer-stats.schema";

const router = Router();

// Epic 4: 實況設定與模板管理路由
router.use("/", streamerSettingsRoutes);

// Epic 4: 收益分析路由
router.use("/revenue", revenueRoutes);

// GET /api/streamer/me/summary?range=30d - 查詢自己的統計
router.get(
  "/me/summary",
  requireAuth(),
  noCache, // 第 6 輪審查 DA：私人統計不可進瀏覽器快取（同機換帳號會看到上一位資料）
  validateRequest(rangeQuerySchema), // ZK：誤拼參數不再靜默用預設範圍
  getSummaryHandler
);

// GET /api/streamer/me/time-series?range=30d&granularity=day - 查詢時間序列資料
router.get(
  "/me/time-series",
  requireAuth(),
  noCache, // 第 6 輪審查 DA：私人統計不可進瀏覽器快取
  validateRequest(timeSeriesQuerySchema), // ZK
  getTimeSeriesHandler
);

// GET /api/streamer/me/heatmap?range=30d - 查詢 Heatmap 資料
router.get(
  "/me/heatmap",
  requireAuth(),
  noCache, // 第 6 輪審查 DA：私人統計不可進瀏覽器快取（伺服端仍有 cacheManager 快取）
  validateRequest(rangeQuerySchema), // ZK
  getHeatmapHandler
);

// GET /api/streamer/me/subscription-trend?range=30d - 查詢訂閱趨勢資料
router.get(
  "/me/subscription-trend",
  requireAuth(),
  noCache, // PL：私人統計不可進瀏覽器快取（同 DA）
  validateRequest(rangeQuerySchema), // ZK
  getSubscriptionTrendHandler
);

// GET /api/streamer/me/game-stats - 遊戲/分類統計
router.get(
  "/me/game-stats",
  requireAuth(),
  noCache,
  validateRequest(rangeQuerySchema),
  getGameStatsHandler
); // PL

// GET /api/streamer/me/videos - VOD 列表
router.get(
  "/me/videos",
  requireAuth(),
  noCache,
  validateRequest(paginationQuerySchema),
  getVideosHandler
); // PL

// GET /api/streamer/me/clips - Clips 列表
router.get(
  "/me/clips",
  requireAuth(),
  noCache,
  validateRequest(paginationQuerySchema),
  getClipsHandler
); // PL

// GET /api/streamer/:streamerId/summary?range=30d - 查詢指定 streamer 的統計（開發模式）
// ⚠️ 注意：這是開發/測試用的端點，生產環境應加上權限控制
if (process.env.NODE_ENV !== "production") {
  router.get(
    "/:streamerId/summary",
    validateRequest(rangeQuerySchema),
    getStreamerSummaryByIdHandler
  );
}

// 第 6 輪審查 CH N2：公開端點匿名可打，任意 channelId 會產生快取 key 與 DB 查詢；
// 凡帶 :streamerId 的路由先驗證格式（與 WebSocket 房間共用同一 pattern）。
router.param("streamerId", (req, res, next, value: unknown) => {
  if (!isValidChannelId(value)) {
    sendError(res, 400, "BAD_REQUEST", "Invalid channelId");
    return;
  }
  next();
});

// Public Routes (Viewer Dashboard Access)
// P2 優化：靜態資料使用長時間快取（5 分鐘）
router.get("/:streamerId/videos", staticDataCache, getPublicVideosHandler);
router.get("/:streamerId/clips", staticDataCache, getPublicClipsHandler);
router.get(
  "/:streamerId/game-stats",
  staticDataCache,
  validateRequest(rangeQuerySchema),
  getPublicGameStatsHandler
);
router.get(
  "/:streamerId/viewer-trends",
  staticDataCache,
  validateRequest(rangeQuerySchema),
  getPublicViewerTrendsHandler
);
router.get(
  "/:streamerId/stream-hourly",
  dynamicCache,
  validateRequest(streamHourlyQuerySchema),
  getPublicStreamHourlyHandler
); // 小時統計較動態，使用 10 秒快取

export const streamerRoutes = router;
