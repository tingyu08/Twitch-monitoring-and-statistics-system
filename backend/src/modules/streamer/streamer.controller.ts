import { sendError } from "../../utils/error-response";
import type { Request, Response } from "express";
import type { AuthRequest } from "../auth/auth.middleware";
import { getStreamerSummary, getStreamerTimeSeries, getStreamerHeatmap } from "./streamer.service";
import { getSubscriptionTrend } from "./subscription-sync.service";
import { streamerLogger } from "../../utils/logger";
import { getSingleStringValue, getStringWithDefault } from "../../utils/request-values";

export async function getSummaryHandler(req: AuthRequest, res: Response): Promise<void> {
  try {
    const streamerId = req.user?.streamerId;

    if (!streamerId) {
      sendError(res, 403, "FORBIDDEN", "Not a streamer"); // PS：已登入非 streamer 回 403，同 requireStreamer
      return;
    }

    const range = getStringWithDefault(req.query.range, "30d");

    // 驗證 range 參數
    if (!["7d", "30d", "90d"].includes(range)) {
      sendError(res, 400, "BAD_REQUEST", "Invalid range parameter. Use 7d, 30d, or 90d.");
      return;
    }

    const summary = await getStreamerSummary(streamerId, range);
    res.json(summary);
  } catch (error) {
    streamerLogger.error("Get Summary Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

/**
 * 開發模式專用：透過 streamerId 查詢任意 streamer 的統計
 * GET /api/streamer/:streamerId/summary?range=30d
 * ⚠️ 僅限開發環境使用，生產環境不會註冊此路由
 */
export async function getStreamerSummaryByIdHandler(req: Request, res: Response): Promise<void> {
  try {
    const streamerId = getSingleStringValue(req.params.streamerId);
    const range = getStringWithDefault(req.query.range, "30d");

    if (!streamerId) {
      sendError(res, 400, "BAD_REQUEST", "streamerId is required");
      return;
    }

    if (!["7d", "30d", "90d"].includes(range)) {
      sendError(res, 400, "BAD_REQUEST", "Invalid range parameter. Use 7d, 30d, or 90d.");
      return;
    }

    const summary = await getStreamerSummary(streamerId, range);
    res.json(summary);
  } catch (error) {
    streamerLogger.error("Get Streamer Summary By ID Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

/**
 * 取得時間序列資料（每日或每週開台統計）
 * GET /api/streamer/me/time-series?range=30d&granularity=day
 */
export async function getTimeSeriesHandler(req: AuthRequest, res: Response): Promise<void> {
  try {
    const streamerId = req.user?.streamerId;

    if (!streamerId) {
      sendError(res, 403, "FORBIDDEN", "Not a streamer"); // PS：已登入非 streamer 回 403，同 requireStreamer
      return;
    }

    const range = getStringWithDefault(req.query.range, "30d");
    const granularity = getStringWithDefault(req.query.granularity, "day");

    // 驗證參數
    if (!["7d", "30d", "90d"].includes(range)) {
      sendError(res, 400, "BAD_REQUEST", "Invalid range parameter. Use 7d, 30d, or 90d.");
      return;
    }

    if (!["day", "week"].includes(granularity)) {
      sendError(res, 400, "BAD_REQUEST", "Invalid granularity parameter. Use day or week.");
      return;
    }

    const timeSeries = await getStreamerTimeSeries(
      streamerId,
      range,
      granularity as "day" | "week"
    );
    res.json(timeSeries);
  } catch (error) {
    streamerLogger.error("Get Time Series Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

/**
 * 取得 Heatmap 資料（一週 × 24 小時的開台分布）
 * GET /api/streamer/me/heatmap?range=30d
 */
export async function getHeatmapHandler(req: AuthRequest, res: Response): Promise<void> {
  try {
    const streamerId = req.user?.streamerId;

    if (!streamerId) {
      sendError(res, 403, "FORBIDDEN", "Not a streamer"); // PS：已登入非 streamer 回 403，同 requireStreamer
      return;
    }

    const range = getStringWithDefault(req.query.range, "30d");

    // 驗證參數
    if (!["7d", "30d", "90d"].includes(range)) {
      sendError(res, 400, "BAD_REQUEST", "Invalid range parameter. Use 7d, 30d, or 90d.");
      return;
    }

    const heatmap = await getStreamerHeatmap(streamerId, range);
    res.json(heatmap);
  } catch (error) {
    streamerLogger.error("Get Heatmap Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

/**
 * 取得訂閱趨勢資料
 * GET /api/streamer/me/subscription-trend?range=30d
 */
export async function getSubscriptionTrendHandler(req: AuthRequest, res: Response): Promise<void> {
  try {
    const streamerId = req.user?.streamerId;

    if (!streamerId) {
      sendError(res, 403, "FORBIDDEN", "Not a streamer"); // PS：已登入非 streamer 回 403，同 requireStreamer
      return;
    }

    const range = getStringWithDefault(req.query.range, "30d");

    // 驗證參數
    if (!["7d", "30d", "90d"].includes(range)) {
      sendError(res, 400, "BAD_REQUEST", "Invalid range parameter. Use 7d, 30d, or 90d.");
      return;
    }

    const trendData = await getSubscriptionTrend(streamerId, range);
    res.json(trendData);
  } catch (error) {
    streamerLogger.error("Get Subscription Trend Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}
