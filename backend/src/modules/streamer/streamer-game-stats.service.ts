// 遊戲/分類統計與觀看趨勢，自 streamer.service.ts 拆出。
// 注意與 streamer-stats.service.ts（公開頻道統計）不同檔。
import { Prisma } from "@prisma/client";

import { parseRawRows, rawAggregateNumber } from "../../db/raw-rows";
import { prisma } from "../../db/prisma";
import { cacheManager } from "../../utils/cache-manager";
import { HourlyStatRange } from "../../types/db-values";
import { rangeCutoffDate, toNumber } from "./streamer.helpers";
import { z } from "zod";

import {
  gameStatsSchema,
  viewerTrendPointSchema,
  type GameStats,
  type ViewerTrendPoint,
} from "./streamer.types";

// SUM(Int) 回 bigint、::float8 回 number，聚合欄位統一轉 number。
const gameStatsRowSchema = z.object({
  gameName: z.string(),
  totalSeconds: rawAggregateNumber.nullable(),
  weightedViewersSum: rawAggregateNumber.nullable(),
  peakViewers: rawAggregateNumber.nullable(),
  streamCount: rawAggregateNumber.nullable(),
});

interface SessionAnalyticsRow {
  // 帶出場次 id，讓前端以 sessionId 查小時分佈
  id: string;
  startedAt: Date;
  durationSeconds: number | null;
  avgViewers: number | null;
  peakViewers: number | null;
  title: string | null;
  category: string | null;
}

async function getGameStatsByChannelId(
  channelId: string,
  cutoffDate: Date,
  endDateExclusive?: Date
): Promise<GameStats[]> {
  const rows = parseRawRows(
    "game-stats",
    gameStatsRowSchema,
    await prisma.$queryRaw(Prisma.sql`
    SELECT
      COALESCE(NULLIF(category, ''), 'Uncategorized') AS "gameName", -- 空字串=未分類
      SUM(COALESCE("durationSeconds", 0)) AS "totalSeconds",
      SUM(COALESCE("avgViewers", 0)::bigint * COALESCE("durationSeconds", 0))::float8 AS "weightedViewersSum",
      MAX(COALESCE("peakViewers", 0))::float8 AS "peakViewers",
      COUNT(*)::float8 AS "streamCount"
    FROM stream_sessions
    WHERE "channelId" = ${channelId} AND "startedAt" >= ${cutoffDate}
      AND (${endDateExclusive ?? null}::timestamp IS NULL OR "startedAt" < ${endDateExclusive ?? null})
      -- 排除直播中場次（時數為 0），與已結束場次口徑一致
      AND "endedAt" IS NOT NULL
    GROUP BY COALESCE(NULLIF(category, ''), 'Uncategorized')
    ORDER BY "totalSeconds" DESC
  `)
  );

  if (rows.length === 0) {
    return [];
  }

  const normalizedRows = rows.map((row) => ({
    gameName: row.gameName,
    totalSeconds: toNumber(row.totalSeconds),
    weightedViewersSum: toNumber(row.weightedViewersSum),
    peakViewers: toNumber(row.peakViewers),
    streamCount: toNumber(row.streamCount),
  }));

  const totalAllSeconds = normalizedRows.reduce((sum, row) => sum + row.totalSeconds, 0);

  return normalizedRows
    .map((row) => ({
      gameName: row.gameName,
      totalHours: Math.round((row.totalSeconds / 3600) * 10) / 10,
      avgViewers: row.totalSeconds > 0 ? Math.round(row.weightedViewersSum / row.totalSeconds) : 0,
      peakViewers: row.peakViewers,
      streamCount: row.streamCount,
      percentage:
        totalAllSeconds > 0 ? Math.round((row.totalSeconds / totalAllSeconds) * 1000) / 10 : 0,
    }))
    .sort((a, b) => b.totalHours - a.totalHours);
}

function buildViewerTrendsFromSessions(sessions: SessionAnalyticsRow[]): ViewerTrendPoint[] {
  return sessions.map((session) => ({
    sessionId: session.id,
    date: session.startedAt.toISOString(),
    title: session.title || "Untitled",
    avgViewers: session.avgViewers || 0,
    peakViewers: session.peakViewers || 0,
    durationHours: Math.round(((session.durationSeconds || 0) / 3600) * 10) / 10,
    category: session.category || "Uncategorized",
  }));
}

export async function getStreamerGameStats(
  streamerId: string,
  range: "7d" | "30d" | "90d" = "30d"
): Promise<GameStats[]> {
  const cacheKey = `streamer:${streamerId}:gameStats:${range}`;
  let channelMissing = false; // 同 getStreamerSummary，佔位空值不快取
  return cacheManager.getOrSetWithTags(
    cacheKey,
    async () => {
      const now = new Date();
      let days = 30;
      if (range === HourlyStatRange.DAYS_7) days = 7;
      if (range === HourlyStatRange.DAYS_90) days = 90;
      const cutoffDate = rangeCutoffDate(now, days);

      const channel = await prisma.channel.findFirst({ where: { streamerId } });
      if (!channel) {
        channelMissing = true;
        return [];
      }

      return getGameStatsByChannelId(channel.id, cutoffDate);
    },
    300,
    [`streamer:${streamerId}`],
    { shouldCache: () => !channelMissing, schema: z.array(gameStatsSchema) }
  );
}

/**
 * 取得頻道的遊戲/分類統計 (By Channel ID)
 */
export async function getChannelGameStats(
  channelId: string,
  range: "7d" | "30d" | "90d" = "30d"
): Promise<GameStats[]> {
  const cacheKey = `channel:${channelId}:gameStats:${range}`;
  // 掛 channel: tag，開台/下播失效能一起清到
  return cacheManager.getOrSetWithTags(
    cacheKey,
    async () => {
      const now = new Date();
      let days = 30;
      if (range === HourlyStatRange.DAYS_7) days = 7;
      if (range === HourlyStatRange.DAYS_90) days = 90;
      const cutoffDate = rangeCutoffDate(now, days);

      return getGameStatsByChannelId(channelId, cutoffDate);
    },
    300,
    [`channel:${channelId}`],
    { schema: z.array(gameStatsSchema) }
  );
}

/**
 * 任意日期範圍版（自訂範圍/全部/任意天數）。
 * 舊 BFF 只把 days 桶成 7/30/90d，自訂範圍與「全部」遊戲統計固定 30 天。
 * startDate 為 UTC 午夜（含），endDateExclusive 為結束日次日 UTC 午夜（不含）。
 */
export async function getChannelGameStatsAndViewerTrendsForRange(
  channelId: string,
  startDate: Date,
  endDateExclusive: Date
): Promise<{ gameStats: GameStats[]; viewerTrends: ViewerTrendPoint[] }> {
  const cacheKey = `channel:${channelId}:gameStatsAndTrends:range:${startDate
    .toISOString()
    .slice(0, 10)}:${endDateExclusive.toISOString().slice(0, 10)}`;
  // 掛 channel: tag，開台/下播失效能一起清到
  return cacheManager.getOrSetWithTags(
    cacheKey,
    async () => {
      const [gameStats, sessions] = await Promise.all([
        getGameStatsByChannelId(channelId, startDate, endDateExclusive),
        prisma.streamSession.findMany({
          where: {
            channelId,
            startedAt: { gte: startDate, lt: endDateExclusive },
            endedAt: { not: null },
          },
          select: {
            id: true,
            startedAt: true,
            title: true,
            avgViewers: true,
            peakViewers: true,
            durationSeconds: true,
            category: true,
          },
          orderBy: { startedAt: "asc" },
        }),
      ]);
      return {
        gameStats,
        viewerTrends: buildViewerTrendsFromSessions(sessions),
      };
    },
    300,
    [`channel:${channelId}`],
    {
      schema: z.object({
        gameStats: z.array(gameStatsSchema),
        viewerTrends: z.array(viewerTrendPointSchema),
      }),
    }
  );
}
