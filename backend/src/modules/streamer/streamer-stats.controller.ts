import { sendError } from "../../utils/error-response";
import type { Request, Response } from "express";
import type { AuthRequest } from "../auth/auth.middleware";
import { getStreamerGameStats, getStreamerVideos, getStreamerClips } from "./streamer.service";
import {
  getPublicChannelGameStats,
  getPublicChannelVideos,
  getPublicChannelClips,
  getPublicViewerTrends,
  getPublicStreamHourlyBySession,
  getPublicStreamHourlyByDate,
  isViewerTrendRange,
} from "./streamer-stats.service";
import { streamerLogger } from "../../utils/logger";
import { getSingleStringValue, getStringWithDefault } from "../../utils/request-values";
import { isValidIsoDate, isSupportedStatsYear } from "../../utils/iso-date";

// 第 6 輪審查 ZT：DB 查詢與快取編排移至 streamer-stats.service，
// controller 只做 HTTP 層（參數驗證、狀態碼、回應）；service 回 null
// 代表頻道/場次不存在，轉 404。

// 分頁參數一律正規化成正整數；page 下限 1、limit 夾在
// 1..100，負數 / 0 / NaN 都回到安全值，避免把負 offset 或 take 傳進 service。
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 100;
// page 也要有上限，否則 page=1e20 之類的超大值讓
// skip = (page - 1) * limit 超出 Prisma/DB 整數範圍而回 500；超限夾到上限（回空頁）。
const MAX_PAGE = 10000;

function parsePagination(rawPage: unknown, rawLimit: unknown): { page: number; limit: number } {
  const page = parseInt(getStringWithDefault(rawPage, "1"), 10);
  const limit = parseInt(getStringWithDefault(rawLimit, String(DEFAULT_PAGE_LIMIT)), 10);
  return {
    page: Number.isFinite(page) && page >= 1 ? Math.min(page, MAX_PAGE) : 1,
    limit: Number.isFinite(limit)
      ? Math.min(Math.max(limit, 1), MAX_PAGE_LIMIT)
      : DEFAULT_PAGE_LIMIT,
  };
}

/**
 * 取得遊戲/分類統計
 * GET /api/streamer/me/game-stats?range=30d
 */
export async function getGameStatsHandler(req: AuthRequest, res: Response): Promise<void> {
  try {
    const streamerId = req.user?.streamerId;
    if (!streamerId) {
      sendError(res, 403, "FORBIDDEN", "Not a streamer"); // 同 PS/requireStreamer
      return;
    }
    const range = getStringWithDefault(req.query.range, "30d");
    if (!["7d", "30d", "90d"].includes(range)) {
      sendError(res, 400, "BAD_REQUEST", "Invalid range parameter.");
      return;
    }
    // Cast strict type
    const stats = await getStreamerGameStats(streamerId, range as "7d" | "30d" | "90d");
    res.json(stats);
  } catch (error) {
    streamerLogger.error("Get Game Stats Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

/**
 * 公開: 取得指定頻道的遊戲/分類統計（帶快取）
 * GET /api/streamer/:channelId/game-stats?range=30d
 */
export async function getPublicGameStatsHandler(req: Request, res: Response): Promise<void> {
  try {
    const channelId = getSingleStringValue(req.params.streamerId);
    if (!channelId) {
      sendError(res, 400, "BAD_REQUEST", "channelId required");
      return;
    }

    const range = getStringWithDefault(req.query.range, "30d");
    if (!["7d", "30d", "90d"].includes(range)) {
      sendError(res, 400, "BAD_REQUEST", "Invalid range parameter.");
      return;
    }

    const stats = await getPublicChannelGameStats(channelId, range as "7d" | "30d" | "90d");

    if (stats === null) {
      sendError(res, 404, "CHANNEL_NOT_FOUND", "Channel not found");
      return;
    }
    res.json(stats);
  } catch (error) {
    streamerLogger.error("Get Public Game Stats Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

/**
 * 取得 VOD 列表
 * GET /api/streamer/me/videos?page=1&limit=20
 */
export async function getVideosHandler(req: AuthRequest, res: Response): Promise<void> {
  try {
    const streamerId = req.user?.streamerId;
    if (!streamerId) {
      sendError(res, 403, "FORBIDDEN", "Not a streamer"); // 同 PS/requireStreamer
      return;
    }
    const { page, limit } = parsePagination(req.query.page, req.query.limit);

    const result = await getStreamerVideos(streamerId, limit, page);
    res.json(result);
  } catch (error) {
    streamerLogger.error("Get Videos Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

/**
 * 取得 Clips 列表
 * GET /api/streamer/me/clips?page=1&limit=20
 */
export async function getClipsHandler(req: AuthRequest, res: Response): Promise<void> {
  try {
    const streamerId = req.user?.streamerId;
    if (!streamerId) {
      sendError(res, 403, "FORBIDDEN", "Not a streamer"); // 同 PS/requireStreamer
      return;
    }
    const { page, limit } = parsePagination(req.query.page, req.query.limit);

    const result = await getStreamerClips(streamerId, limit, page);
    res.json(result);
  } catch (error) {
    streamerLogger.error("Get Clips Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

/**
 * 公開: 取得指定頻道的 VOD 列表（觀眾追蹤名單用）
 * GET /api/streamer/:channelId/videos
 */
export async function getPublicVideosHandler(req: Request, res: Response): Promise<void> {
  try {
    const channelId = getSingleStringValue(req.params.streamerId); // 參數名稱是 streamerId 但其實是 channelId
    if (!channelId) {
      sendError(res, 400, "BAD_REQUEST", "channelId required");
      return;
    }

    const result = await getPublicChannelVideos(channelId);
    if (result === null) {
      sendError(res, 404, "CHANNEL_NOT_FOUND", "Channel not found");
      return;
    }
    res.json(result);
  } catch (error) {
    streamerLogger.error("Get Public Videos Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

/**
 * 公開: 取得指定頻道的 Clips 列表（觀眾追蹤名單用）
 * GET /api/streamer/:channelId/clips
 */
export async function getPublicClipsHandler(req: Request, res: Response): Promise<void> {
  try {
    const channelId = getSingleStringValue(req.params.streamerId); // 參數名稱是 streamerId 但其實是 channelId
    if (!channelId) {
      sendError(res, 400, "BAD_REQUEST", "channelId required");
      return;
    }

    const result = await getPublicChannelClips(channelId);
    if (result === null) {
      sendError(res, 404, "CHANNEL_NOT_FOUND", "Channel not found");
      return;
    }
    res.json(result);
  } catch (error) {
    streamerLogger.error("Get Public Clips Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

/**
 * 公開: 取得指定頻道的觀眾人數趨勢（帶快取）
 * GET /api/streamer/:channelId/viewer-trends?range=30d
 */
export async function getPublicViewerTrendsHandler(req: Request, res: Response): Promise<void> {
  try {
    const channelId = getSingleStringValue(req.params.streamerId);
    if (!channelId) {
      sendError(res, 400, "BAD_REQUEST", "channelId required");
      return;
    }

    const range = getStringWithDefault(req.query.range, "30d");
    if (!isViewerTrendRange(range)) {
      sendError(res, 400, "BAD_REQUEST", "Invalid range parameter.");
      return;
    }

    const data = await getPublicViewerTrends(channelId, range);

    if (data === null) {
      sendError(res, 404, "CHANNEL_NOT_FOUND", "Channel not found");
      return;
    }
    res.json(data);
  } catch (error) {
    streamerLogger.error("Get Public Viewer Trends Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}

// sessionId 只接受常見 id 字元（cuid / uuid），拒絕異常輸入。
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// 舊前端（含 BFF 舊快取資料沒有 sessionId 時）會把完整 ISO
// timestamp 傳進 date；BK 只收 YYYY-MM-DD 導致 400。這裡相容 UTC ISO timestamp，
// 語意同 BK 之前：取「該時間點起 24 小時內」最早一場，也就是該場本身。
function isValidIsoTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)) {
    return false;
  }
  return !Number.isNaN(new Date(value).getTime());
}

/**
 * 公開: 取得特定直播的小時觀眾分佈（帶快取）
 * GET /api/streamer/:channelId/stream-hourly?sessionId=<id>
 * GET /api/streamer/:channelId/stream-hourly?date=YYYY-MM-DD（相容舊前端，亦接受 ISO timestamp）
 *
 * 新路徑以 sessionId 精準指定場次（同日多場可選到第二場），
 * 快取以 session 為單位。sessionId 格式錯誤回 400；不存在或不屬於此頻道回 404
 * （兩者不區分，避免探測其他頻道的場次）。
 */
export async function getPublicStreamHourlyHandler(req: Request, res: Response): Promise<void> {
  try {
    const channelId = getSingleStringValue(req.params.streamerId);
    const sessionId = getSingleStringValue(req.query.sessionId);
    const date = getSingleStringValue(req.query.date);

    if (!channelId || (!sessionId && !date)) {
      sendError(res, 400, "BAD_REQUEST", "channelId and sessionId (or date) required");
      return;
    }

    // sessionId 格式檢查在任何 DB 查詢之前，且優先於 date。
    if (sessionId) {
      if (!SESSION_ID_PATTERN.test(sessionId)) {
        sendError(res, 400, "BAD_REQUEST", "Invalid sessionId parameter.");
        return;
      }

      const data = await getPublicStreamHourlyBySession(channelId, sessionId);

      if (data === null) {
        sendError(res, 404, "SESSION_NOT_FOUND", "Session not found");
        return;
      }
      res.json(data);
      return;
    }

    const dateValue = date as string;
    let rangeStart: Date;
    if (isValidIsoDate(dateValue)) {
      rangeStart = new Date(`${dateValue}T00:00:00.000Z`);
    } else if (isValidIsoTimestamp(dateValue)) {
      rangeStart = new Date(dateValue);
    } else {
      sendError(res, 400, "BAD_REQUEST", "Invalid date parameter. Expected YYYY-MM-DD.");
      return;
    }
    // 格式合法但年份超出支援範圍（0000、9999）送進
    // PostgreSQL 會報錯變 500，比照 viewer 統計端點擋下。
    if (!isSupportedStatsYear(rangeStart)) {
      sendError(res, 400, "BAD_REQUEST", "Invalid date parameter. Expected YYYY-MM-DD.");
      return;
    }
    const rangeEnd = new Date(rangeStart.getTime() + 24 * 60 * 60 * 1000);

    const data = await getPublicStreamHourlyByDate(channelId, rangeStart, rangeEnd);
    if (data === null) {
      sendError(res, 404, "CHANNEL_NOT_FOUND", "Channel not found");
      return;
    }
    res.json(data);
  } catch (error) {
    streamerLogger.error("Get Public Stream Hourly Error:", error);
    sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
  }
}
