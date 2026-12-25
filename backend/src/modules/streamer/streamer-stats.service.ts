import { prisma } from "../../db/prisma";
import { getChannelGameStats } from "./streamer.service";
import { cacheManager, CacheTTL, getAdaptiveTTL } from "../../utils/cache-manager";
import type { CacheSetOptions } from "../../utils/cache-manager";
import { CacheTags } from "../../constants";
import { channelExists } from "../../services/channel-lookup.service";

/**
 * 第 6 輪審查 ZT：公開統計的 DB 查詢與快取編排自
 * streamer-stats.controller 移入本 service（純搬移，查詢順序/次數、
 * 快取鍵、TTL、tags 與回應形狀不變）。回 null 一律代表「頻道/場次
 * 不存在」，由 controller 轉 404；null 不寫入快取。
 */

// 公開趨勢 range 只接受白名單；controller 驗證與 service 快取鍵共用。
export const VIEWER_TREND_RANGE_DAYS = { "7d": 7, "30d": 30, "90d": 90 } as const;
export type ViewerTrendRange = keyof typeof VIEWER_TREND_RANGE_DAYS;

export function isViewerTrendRange(value: string): value is ViewerTrendRange {
  return Object.prototype.hasOwnProperty.call(VIEWER_TREND_RANGE_DAYS, value);
}

// getOrSetWithTags 會把 factory 回的 null 照樣寫進 L1/Redis
// （讀回時才當未命中），公開端點的「找不到」結果要完全不寫入。
const CACHE_NON_NULL_ONLY: CacheSetOptions = { shouldCache: (value) => value !== null };

// 公開 VOD/Clips 每個 Channel 最多存 6 部，take 與 envelope limit 同源。
const PUBLIC_CHANNEL_MEDIA_LIMIT = 6;

/**
 * 公開: 指定頻道的遊戲/分類統計（帶快取）；頻道不存在回 null。
 * 注意外層快取鍵 gamestats 與內層 getChannelGameStats 的 gameStats
 * 只差大小寫，不可統一，否則內層會等外層自己的 pending promise。
 */
export async function getPublicChannelGameStats(channelId: string, range: "7d" | "30d" | "90d") {
  const cacheKey = `channel:${channelId}:gamestats:${range}`;
  const ttl = getAdaptiveTTL(CacheTTL.MEDIUM, cacheManager);

  return cacheManager.getOrSetWithTags(
    cacheKey,
    async () => {
      // 比照 viewer-trends，不存在的頻道回 null（null 不進快取），
      // 也不呼叫 service（它內層還有一層快取），避免任意 channelId 的空結果污染 L1/Redis。
      if (!(await channelExists(channelId))) {
        return null;
      }
      return await getChannelGameStats(channelId, range);
    },
    ttl,
    [`channel:${channelId}`, CacheTags.STREAMER_PUBLIC_GAME_STATS],
    CACHE_NON_NULL_ONLY
  );
}

/**
 * 公開: 指定頻道的 VOD 列表（觀眾追蹤名單用）；頻道不存在回 null。
 * 使用 ViewerChannelVideo 表，此表每個 Channel 最多存 6 部最新影片，
 * 專門優化給觀眾追蹤名單使用，避免查詢實況主的完整 Video 表。
 */
export async function getPublicChannelVideos(channelId: string) {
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
    take: PUBLIC_CHANNEL_MEDIA_LIMIT,
  });

  // 查無影片時確認頻道存在，不存在回 null（controller 轉 404）
  if (videos.length === 0 && !(await channelExists(channelId))) {
    return null;
  }

  return {
    data: videos,
    total: videos.length,
    page: 1,
    limit: PUBLIC_CHANNEL_MEDIA_LIMIT,
    totalPages: 1,
  };
}

/**
 * 公開: 指定頻道的 Clips 列表（觀眾追蹤名單用）；頻道不存在回 null。
 * 使用 ViewerChannelClip 表，此表每個 Channel 只保留觀看次數最高的 6 部剪輯，
 * 專門優化給觀眾追蹤名單使用，避免查詢實況主的完整 Clip 表。
 */
export async function getPublicChannelClips(channelId: string) {
  const clips = await prisma.viewerChannelClip.findMany({
    where: { channelId },
    orderBy: { viewCount: "desc" },
    select: {
      id: true,
      twitchClipId: true,
      // 不回傳 creatorName（刪帳無法清除、見 twitch-video.service）
      title: true,
      url: true,
      thumbnailUrl: true,
      viewCount: true,
      duration: true,
      createdAt: true,
    },
    take: PUBLIC_CHANNEL_MEDIA_LIMIT,
  });

  if (clips.length === 0 && !(await channelExists(channelId))) {
    return null;
  }

  return {
    // creatorName 固定 null 維持回應形狀，不洩漏刪帳者名稱
    data: clips.map((clip) => ({ ...clip, creatorName: null as string | null })),
    total: clips.length,
    page: 1,
    limit: PUBLIC_CHANNEL_MEDIA_LIMIT,
    totalPages: 1,
  };
}

/**
 * 公開: 指定頻道的觀眾人數趨勢（帶快取）；頻道不存在回 null。
 * range 同時是快取鍵的一部分，故傳 range 字串而非天數。
 */
export async function getPublicViewerTrends(channelId: string, range: ViewerTrendRange) {
  const days = VIEWER_TREND_RANGE_DAYS[range];
  const cacheKey = `channel:${channelId}:viewertrends:${range}`;
  const ttl = getAdaptiveTTL(CacheTTL.MEDIUM, cacheManager);

  return cacheManager.getOrSetWithTags(
    cacheKey,
    async () => {
      // 不存在的 channel 以前 throw 變 500；改回 null
      // （同 stream-hourly，null 視為未命中不會被快取），由 controller 回 404。
      if (!(await channelExists(channelId))) {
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
          // 與 BFF 一致帶出 sessionId
          sessionId: s.id,
          date: s.startedAt.toISOString().split("T")[0],
          title: s.title || "Untitled",
          avgViewers: s.avgViewers || 0,
          peakViewers: s.peakViewers || 0,
          durationHours: Math.round(((s.durationSeconds || 0) / 3600) * 10) / 10,
          category: s.category || "Uncategorized", // 未分類不可冒充 Just Chatting
        })
      );
    },
    ttl,
    [`channel:${channelId}`, CacheTags.STREAMER_PUBLIC_VIEWER_TRENDS],
    CACHE_NON_NULL_ONLY
  );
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
 * 公開: 特定直播的小時觀眾分佈（帶快取）；場次不存在或不屬於此頻道
 * 回 null（兩者不區分，避免探測其他頻道的場次）。
 * 快取以 session 為單位；已結束場次可能被重開（斷線重連重用 session），
 * 未結束不進長快取；已結束的快取鍵帶 endedAt 版本，重開後再結束
 * 會換鍵，不會讀到截斷的舊曲線。先以 PK 查 endedAt（不帶 metrics）。
 */
export async function getPublicStreamHourlyBySession(channelId: string, targetSessionId: string) {
  // 歷史資料使用較長的 TTL（30 分鐘），因為不會再變動
  const ttl = getAdaptiveTTL(CacheTTL.VERY_LONG, cacheManager);
  const tags = [`channel:${channelId}`, CacheTags.STREAMER_PUBLIC_STREAM_HOURLY];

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
    // buildHourlyFromSession 含 Math.random 模擬曲線，必須留在
    // factory 內，否則每次請求曲線都不同。
    return session ? buildHourlyFromSession(session) : null;
  };
  // 進行中場次走短 TTL 快取（30 秒），避免公開端點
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
}

/**
 * 公開: 日期範圍內最早一場的小時觀眾分佈（舊前端相容路徑）。
 * 回 null 代表頻道不存在（controller 轉 404）；回 [] 代表頻道存在
 * 但範圍內無場次，或 match 後場次被刪的競態（維持 200 []）。
 */
export async function getPublicStreamHourlyByDate(
  channelId: string,
  rangeStart: Date,
  rangeEnd: Date
) {
  // 舊寫法以 rangeStart（ISO timestamp 可到毫秒）當快取鍵，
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
    // 同日多場時固定取最早一場，避免無 orderBy
    // 回傳任意 session。
    orderBy: { startedAt: "asc" },
    select: { id: true },
  });

  if (match) {
    // ?? []：match 後場次消失回 200 []，不可變 404（null 在本函式
    // 是「頻道不存在」，與 BySession 的「場次不存在」不同義）。
    return (await getPublicStreamHourlyBySession(channelId, match.id)) ?? [];
  }

  // 查無場次時比照 viewer-trends，頻道不存在回 null；
  // 頻道存在但當天沒開台回 []。兩者都不快取。
  if (!(await channelExists(channelId))) {
    return null;
  }
  return [];
}
