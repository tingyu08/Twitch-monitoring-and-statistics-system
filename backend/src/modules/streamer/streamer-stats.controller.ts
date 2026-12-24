import type { Request, Response } from "express";
import type { AuthRequest } from "../auth/auth.middleware";
import { prisma } from "../../db/prisma";
import {
  getChannelGameStats,
  getStreamerGameStats,
  getStreamerVideos,
  getStreamerClips,
} from "./streamer.service";
import { streamerLogger } from "../../utils/logger";
import { cacheManager, CacheTTL, getAdaptiveTTL } from "../../utils/cache-manager";
import type { CacheSetOptions } from "../../utils/cache-manager";
import { CacheTags } from "../../constants";
import { getSingleStringValue, getStringWithDefault } from "../../utils/request-values";
import { isValidIsoDate, isSupportedStatsYear } from "../../utils/iso-date";

// 第 6 輪審查 BK N2：分頁參數一律正規化成正整數；page 下限 1、limit 夾在
// 1..100，負數 / 0 / NaN 都回到安全值，避免把負 offset 或 take 傳進 service。
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 100;
// 第 6 輪審查 EL N1：page 也要有上限，否則 page=1e20 之類的超大值讓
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

// 第 6 輪審查 BK N3：公開趨勢 range 只接受白名單；stream-hourly 的 date 必須是
// YYYY-MM-DD 且為真實日期（2026-02-30 會被 Date 自動進位，要拒絕）。
const VIEWER_TREND_RANGE_DAYS = { "7d": 7, "30d": 30, "90d": 90 } as const;
type ViewerTrendRange = keyof typeof VIEWER_TREND_RANGE_DAYS;

function isViewerTrendRange(value: string): value is ViewerTrendRange {
  return Object.prototype.hasOwnProperty.call(VIEWER_TREND_RANGE_DAYS, value);
}

// 第 6 輪審查 CH N2：getOrSetWithTags 會把 factory 回的 null 照樣寫進 L1/Redis
// （讀回時才當未命中），公開端點的「找不到」結果要完全不寫入。
const CACHE_NON_NULL_ONLY: CacheSetOptions = { shouldCache: (value) => value !== null };

/**
 * 取得遊戲/分類統計
 * GET /api/streamer/me/game-stats?range=30d
 */
export async function getGameStatsHandler(req: AuthRequest, res: Response): Promise<void> {
  try {
    const streamerId = req.user?.streamerId;
    if (!streamerId) {
      res.status(403).json({ error: "Not a streamer" }); // QC：同 PS/requireStreamer
      return;
    }
    const range = getStringWithDefault(req.query.range, "30d");
    if (!["7d", "30d", "90d"].includes(range)) {
      res.status(400).json({ error: "Invalid range parameter." });
      return;
    }
    // Cast strict type
    const stats = await getStreamerGameStats(streamerId, range as "7d" | "30d" | "90d");
    res.json(stats);
  } catch (error) {
    streamerLogger.error("Get Game Stats Error:", error);
    res.status(500).json({ error: "Internal Server Error" });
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
      res.status(400).json({ error: "channelId required" });
      return;
    }

    const range = getStringWithDefault(req.query.range, "30d");
    if (!["7d", "30d", "90d"].includes(range)) {
      res.status(400).json({ error: "Invalid range parameter." });
      return;
    }

    // 快取鍵
    const cacheKey = `channel:${channelId}:gamestats:${range}`;
    const ttl = getAdaptiveTTL(CacheTTL.MEDIUM, cacheManager);

    const stats = await cacheManager.getOrSetWithTags(
      cacheKey,
      async () => {
        // 第 6 輪審查 CH N2：比照 viewer-trends，不存在的頻道回 null（null 不進快取），
        // 也不呼叫 service（它內層還有一層快取），避免任意 channelId 的空結果污染 L1/Redis。
        const channel = await prisma.channel.findUnique({
          where: { id: channelId },
          select: { id: true },
        });
        if (!channel) {
          return null;
        }
        return await getChannelGameStats(channelId, range as "7d" | "30d" | "90d");
      },
      ttl,
      [`channel:${channelId}`, CacheTags.STREAMER_PUBLIC_GAME_STATS],
      CACHE_NON_NULL_ONLY
    );

    if (stats === null) {
      res.status(404).json({ error: "Channel not found" });
      return;
    }
    res.json(stats);
  } catch (error) {
    streamerLogger.error("Get Public Game Stats Error:", error);
    res.status(500).json({ error: "Internal Server Error" });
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
      res.status(403).json({ error: "Not a streamer" }); // QC：同 PS/requireStreamer
      return;
    }
    const { page, limit } = parsePagination(req.query.page, req.query.limit);

    const result = await getStreamerVideos(streamerId, limit, page);
    res.json(result);
  } catch (error) {
    streamerLogger.error("Get Videos Error:", error);
    res.status(500).json({ error: "Internal Server Error" });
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
      res.status(403).json({ error: "Not a streamer" }); // QC：同 PS/requireStreamer
      return;
    }
    const { page, limit } = parsePagination(req.query.page, req.query.limit);

    const result = await getStreamerClips(streamerId, limit, page);
    res.json(result);
  } catch (error) {
    streamerLogger.error("Get Clips Error:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}

/**
 * 公開: 取得指定頻道的 VOD 列表（觀眾追蹤名單用）
 * GET /api/streamer/:channelId/videos
 *
 * 使用 ViewerChannelVideo 表，此表每個 Channel 最多存 6 部最新影片，
 * 專門優化給觀眾追蹤名單使用，避免查詢實況主的完整 Video 表。
 */
export async function getPublicVideosHandler(req: Request, res: Response): Promise<void> {
  try {
    const channelId = getSingleStringValue(req.params.streamerId); // 參數名稱是 streamerId 但其實是 channelId
    if (!channelId) {
      res.status(400).json({ error: "channelId required" });
      return;
    }

    // 直接查詢 ViewerChannelVideo 表（已按 Channel 分離，效能最佳）
    const videos = await prisma.viewerChannelVideo.findMany({
      where: { channelId },
      orderBy: { publishedAt: "desc" },
      select: {
        id: true,
        twitchVideoId: true,
        title: true,
        url: true,
        thumbnailUrl: true,
        viewCount: true,
        duration: true,
        publishedAt: true,
      },
      take: 6, // 最多 6 部
    });

    // QV：查無影片時確認頻道存在，不存在回 404（與其他公開端點一致）
    if (videos.length === 0) {
      const channel = await prisma.channel.findUnique({
        where: { id: channelId },
        select: { id: true },
      });
      if (!channel) {
        res.status(404).json({ error: "Channel not found" });
        return;
      }
    }

    res.json({
      data: videos,
      total: videos.length,
      page: 1,
      limit: 6,
      totalPages: 1,
    });
  } catch (error) {
    streamerLogger.error("Get Public Videos Error:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}

/**
 * 公開: 取得指定頻道的 Clips 列表（觀眾追蹤名單用）
 * GET /api/streamer/:channelId/clips
 *
 * 使用 ViewerChannelClip 表，此表每個 Channel 只保留觀看次數最高的 6 部剪輯，
 * 專門優化給觀眾追蹤名單使用，避免查詢實況主的完整 Clip 表。
 */
export async function getPublicClipsHandler(req: Request, res: Response): Promise<void> {
  try {
    const channelId = getSingleStringValue(req.params.streamerId); // 參數名稱是 streamerId 但其實是 channelId
    if (!channelId) {
      res.status(400).json({ error: "channelId required" });
      return;
    }

    // 直接查詢 ViewerChannelClip 表（已按 Channel 分離，效能最佳）
    const clips = await prisma.viewerChannelClip.findMany({
      where: { channelId },
      orderBy: { viewCount: "desc" },
      select: {
        id: true,
        twitchClipId: true,
        // TY：不回傳 creatorName（刪帳無法清除、見 twitch-video.service）
        title: true,
        url: true,
        thumbnailUrl: true,
        viewCount: true,
        duration: true,
        createdAt: true,
      },
      take: 6, // 最多 6 部
    });

    if (clips.length === 0) {
      const channel = await prisma.channel.findUnique({
        where: { id: channelId },
        select: { id: true },
      });
      if (!channel) {
        res.status(404).json({ error: "Channel not found" });
        return;
      }
    }

    res.json({
      // TY：creatorName 固定 null 維持回應形狀，不洩漏刪帳者名稱
      data: clips.map((clip) => ({ ...clip, creatorName: null as string | null })),
      total: clips.length,
      page: 1,
      limit: 6,
      totalPages: 1,
    });
  } catch (error) {
    streamerLogger.error("Get Public Clips Error:", error);
    res.status(500).json({ error: "Internal Server Error" });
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
      res.status(400).json({ error: "channelId required" });
      return;
    }

    const range = getStringWithDefault(req.query.range, "30d");
    if (!isViewerTrendRange(range)) {
      res.status(400).json({ error: "Invalid range parameter." });
      return;
    }
    const days = VIEWER_TREND_RANGE_DAYS[range];

    // 快取鍵
    const cacheKey = `channel:${channelId}:viewertrends:${range}`;
    const ttl = getAdaptiveTTL(CacheTTL.MEDIUM, cacheManager);

    const data = await cacheManager.getOrSetWithTags(
      cacheKey,
      async () => {
        const channel = await prisma.channel.findUnique({
          where: { id: channelId },
          select: { id: true },
        });

        // 第 6 輪審查 BS：不存在的 channel 以前 throw 變 500；改回 null
        // （同 stream-hourly，null 視為未命中不會被快取），由外層回 404。
        if (!channel) {
          return null;
        }

        const startDate = new Date();
        startDate.setDate(startDate.getDate() - days);

        const sessions = await prisma.streamSession.findMany({
          where: {
            channelId: channelId,
            startedAt: { gte: startDate },
            endedAt: { not: null },
          },
          orderBy: { startedAt: "asc" },
          select: {
            id: true,
            startedAt: true,
            title: true,
            category: true,
            avgViewers: true,
            peakViewers: true,
            durationSeconds: true,
          },
        });

        return sessions.map(
          (s: {
            id: string;
            startedAt: Date;
            title: string | null;
            category: string | null;
            avgViewers: number | null;
            peakViewers: number | null;
            durationSeconds: number | null;
          }) => ({
            // 第 6 輪審查 BO N1：與 BFF 一致帶出 sessionId
            sessionId: s.id,
            date: s.startedAt.toISOString().split("T")[0],
            title: s.title || "Untitled",
            avgViewers: s.avgViewers || 0,
            peakViewers: s.peakViewers || 0,
            durationHours: Math.round(((s.durationSeconds || 0) / 3600) * 10) / 10,
            category: s.category || "Uncategorized", // UY：未分類不可冒充 Just Chatting
          })
        );
      },
      ttl,
      [`channel:${channelId}`, CacheTags.STREAMER_PUBLIC_VIEWER_TRENDS],
      CACHE_NON_NULL_ONLY
    );

    if (data === null) {
      res.status(404).json({ error: "Channel not found" });
      return;
    }
    res.json(data);
  } catch (error) {
    streamerLogger.error("Get Public Viewer Trends Error:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}

type HourlySession = {
  id: string;
  startedAt: Date;
  durationSeconds: number | null;
  avgViewers: number | null;
  peakViewers: number | null;
  metrics: Array<{ timestamp: Date; viewerCount: number }>;
};

const HOURLY_SESSION_SELECT = {
  id: true,
  startedAt: true,
  durationSeconds: true,
  avgViewers: true,
  peakViewers: true,
  metrics: {
    orderBy: { timestamp: "asc" as const },
    select: {
      timestamp: true,
      viewerCount: true,
    },
  },
};

// 第 6 輪審查 BO N1：sessionId 只接受常見 id 字元（cuid / uuid），拒絕異常輸入。
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// 第 6 輪審查 BO N1：舊前端（含 BFF 舊快取資料沒有 sessionId 時）會把完整 ISO
// timestamp 傳進 date；BK 只收 YYYY-MM-DD 導致 400。這裡相容 UTC ISO timestamp，
// 語意同 BK 之前：取「該時間點起 24 小時內」最早一場，也就是該場本身。
function isValidIsoTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(value)) {
    return false;
  }
  return !Number.isNaN(new Date(value).getTime());
}

function buildHourlyFromSession(
  session: HourlySession
): Array<{ timestamp: string; viewers: number }> {
  // 1. 如果有真實數據 (Metrics)，優先使用
  if (session.metrics && session.metrics.length > 0) {
    return session.metrics.map((m: { timestamp: Date; viewerCount: number }) => ({
      timestamp: m.timestamp.toISOString(),
      viewers: m.viewerCount,
    }));
  }

  // 2. 如果沒有真實數據，且無法模擬 (無 duration/avg)，回傳空
  if (!session.durationSeconds || !session.avgViewers) {
    return [];
  }

  // 3. Fallback: 使用模擬演算法 (舊資料/未能採集到時使用)
  const durationHours = Math.ceil(session.durationSeconds / 3600);
  const result = [];
  const avg = session.avgViewers;
  const peak = session.peakViewers || avg * 1.2;

  for (let i = 0; i < durationHours; i++) {
    // 模擬曲線：中間高，兩邊低
    // 使用正弦波模擬: sin(0..PI) -> 0..1..0
    const progress = (i + 0.5) / durationHours; // 0.1 ~ 0.9
    const curve = Math.sin(progress * Math.PI); // 0 ~ 1 ~ 0

    // 基礎值是平均值的 80%，加上曲線部分帶來的增量
    let viewers = avg * 0.8 + (peak - avg * 0.8) * curve;

    // 加入一點隨機波動 (+- 5%)
    const noise = 1 + (Math.random() * 0.1 - 0.05);
    viewers *= noise;

    // 確保不超過 Peak，不低於 0
    viewers = Math.min(peak, Math.max(0, viewers));

    // 計算該小時的準確時間
    const pointTime = new Date(session.startedAt.getTime() + i * 60 * 60 * 1000);

    result.push({
      timestamp: pointTime.toISOString(),
      viewers: Math.round(viewers),
    });
  }

  return result;
}

/**
 * 公開: 取得特定直播的小時觀眾分佈（帶快取）
 * GET /api/streamer/:channelId/stream-hourly?sessionId=<id>
 * GET /api/streamer/:channelId/stream-hourly?date=YYYY-MM-DD（相容舊前端，亦接受 ISO timestamp）
 *
 * 第 6 輪審查 BO N1：新路徑以 sessionId 精準指定場次（同日多場可選到第二場），
 * 快取以 session 為單位。sessionId 格式錯誤回 400；不存在或不屬於此頻道回 404
 * （兩者不區分，避免探測其他頻道的場次）。
 */
export async function getPublicStreamHourlyHandler(req: Request, res: Response): Promise<void> {
  try {
    const channelId = getSingleStringValue(req.params.streamerId);
    const sessionId = getSingleStringValue(req.query.sessionId);
    const date = getSingleStringValue(req.query.date);

    if (!channelId || (!sessionId && !date)) {
      res.status(400).json({ error: "channelId and sessionId (or date) required" });
      return;
    }

    // 歷史資料使用較長的 TTL（30 分鐘），因為不會再變動
    const ttl = getAdaptiveTTL(CacheTTL.VERY_LONG, cacheManager);
    const tags = [`channel:${channelId}`, CacheTags.STREAMER_PUBLIC_STREAM_HOURLY];

    // 快取以 session 為單位；factory 回 null 代表找不到（第 6 輪審查 CH N2：null 不寫入快取）
    // 第 6 輪審查 HH：已結束場次可能被重開（斷線重連重用 session），
    // 未結束不進長快取；已結束的快取鍵帶 endedAt 版本，重開後再結束
    // 會換鍵，不會讀到截斷的舊曲線。先以 PK 查 endedAt（不帶 metrics）。
    const getSessionHourly = async (targetSessionId: string) => {
      const meta = await prisma.streamSession.findFirst({
        where: { id: targetSessionId, channelId },
        select: { endedAt: true },
      });
      if (!meta) return null;
      const load = async () => {
        const session: HourlySession | null = await prisma.streamSession.findFirst({
          where: { id: targetSessionId, channelId },
          select: HOURLY_SESSION_SELECT,
        });
        return session ? buildHourlyFromSession(session) : null;
      };
      // 第 6 輪審查 HM：進行中場次走短 TTL 快取（30 秒），避免公開端點
      // 每次請求都查全部 metrics；短 TTL 不會留下截斷的長期舊曲線
      if (!meta.endedAt) {
        return cacheManager.getOrSetWithTags(
          `channel:${channelId}:streamhourly:session:${targetSessionId}:live`,
          load,
          getAdaptiveTTL(CacheTTL.SHORT, cacheManager),
          tags,
          CACHE_NON_NULL_ONLY
        );
      }
      return cacheManager.getOrSetWithTags(
        `channel:${channelId}:streamhourly:session:${targetSessionId}:ended:${meta.endedAt.getTime()}`,
        load,
        ttl,
        tags,
        CACHE_NON_NULL_ONLY
      );
    };

    if (sessionId) {
      if (!SESSION_ID_PATTERN.test(sessionId)) {
        res.status(400).json({ error: "Invalid sessionId parameter." });
        return;
      }

      const data = await getSessionHourly(sessionId);

      if (data === null) {
        res.status(404).json({ error: "Session not found" });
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
      res.status(400).json({ error: "Invalid date parameter. Expected YYYY-MM-DD." });
      return;
    }
    // 第 6 輪審查 EX：格式合法但年份超出支援範圍（0000、9999）送進
    // PostgreSQL 會報錯變 500，比照 viewer 統計端點擋下。
    if (!isSupportedStatsYear(rangeStart)) {
      res.status(400).json({ error: "Invalid date parameter. Expected YYYY-MM-DD." });
      return;
    }
    const rangeEnd = new Date(rangeStart.getTime() + 24 * 60 * 60 * 1000);

    // 第 6 輪審查 CH N2：舊寫法以 rangeStart（ISO timestamp 可到毫秒）當快取鍵，
    // 同一場可被任意多個 key 重複快取；查無場次的 [] 也被快取 30 分鐘。
    // 改為先以索引查出場次 id（不帶 metrics），再走與 sessionId 分支相同的
    // session 快取鍵——快取鍵正規化成「每場一個」，不再有 date 鍵。
    const match = await prisma.streamSession.findFirst({
      where: {
        channelId: channelId,
        startedAt: {
          gte: rangeStart,
          lt: rangeEnd,
        },
      },
      // 第 6 輪審查 BF：同日多場時固定取最早一場，避免無 orderBy
      // 回傳任意 session。
      orderBy: { startedAt: "asc" },
      select: { id: true },
    });

    if (match) {
      res.json((await getSessionHourly(match.id)) ?? []);
      return;
    }

    // 第 6 輪審查 CH N2：查無場次時比照 viewer-trends，頻道不存在回 404；
    // 頻道存在但當天沒開台回 []。兩者都不快取。
    const channel = await prisma.channel.findUnique({
      where: { id: channelId },
      select: { id: true },
    });
    if (!channel) {
      res.status(404).json({ error: "Channel not found" });
      return;
    }
    res.json([]);
  } catch (error) {
    streamerLogger.error("Get Public Stream Hourly Error:", error);
    res.status(500).json({ error: "Internal Server Error" });
  }
}
