// 開台總覽與時間序列，自 streamer.service.ts 拆出。
import { Prisma } from "@prisma/client";

import { parseRawRows, rawAggregateNumber, rawBigIntToNumber } from "../../db/raw-rows";
import { prisma } from "../../db/prisma";
import { cacheManager } from "../../utils/cache-manager";
import { startOfUtcDay, toUtcDateKey } from "../../utils/iso-date";
import { rangeCutoffDate, resolveRangeDays, toNumber } from "./streamer.helpers";
import { z } from "zod";

import {
  streamerSummarySchema,
  timeSeriesResponseSchema,
  type StreamerSummary,
  type TimeSeriesDataPoint,
  type TimeSeriesResponse,
} from "./streamer.types";

// SUM(...)::float8 回 number、COUNT(*) 回 bigint，統一轉 number。
const streamerSummaryRowSchema = z.object({
  totalSeconds: rawAggregateNumber.nullable(),
  sessionCount: rawBigIntToNumber,
});

// bucketDate 是 date 欄位，Prisma 反序列化成 JS Date（UTC 午夜）。
const timeSeriesAggregateRowSchema = z.object({
  bucketDate: z.date(),
  totalSeconds: rawAggregateNumber.nullable(),
  sessionCount: z.number(),
});
type TimeSeriesAggregateRow = z.infer<typeof timeSeriesAggregateRowSchema>;

// 直接拿 Date 當 Map key 永遠比對不到字串 key，
// 整段 time-series 會全是 0。先正規化成 YYYY-MM-DD 字串。
function toDateKey(value: string | Date): string {
  if (value instanceof Date) {
    return toUtcDateKey(value);
  }
  return value.slice(0, 10);
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/**
 * UTC 午夜起算（不改傳入的物件）。
 * 舊寫法用 `now - days*DAY` 當 cutoff：cutoff 是「現在的時刻」，第一天只剩
 * 一部分、最後一天（今天）不在 key 裡，圖表永遠漏掉今天。
 */
function startOfUTCDay(date: Date): Date {
  return startOfUtcDay(date);
}

/** 該日期所在週的週一（UTC 午夜起算，不改傳入的物件）。 */
function startOfUTCWeek(date: Date): Date {
  const d = startOfUTCDay(date);
  const day = d.getUTCDay(); // 0 = 週日
  d.setUTCDate(d.getUTCDate() + (day === 0 ? -6 : 1 - day));
  return d;
}

async function getChannelIdByStreamerId(streamerId: string): Promise<string | null> {
  const cacheKey = `streamer:${streamerId}:channelId`;
  // 掛 streamer: tag，刪帳失效清得到
  return cacheManager.getOrSetWithTags(
    cacheKey,
    async () => {
      const channel = await prisma.channel.findFirst({
        where: { streamerId },
        select: { id: true },
      });
      return channel?.id ?? null;
    },
    600, // 10 分鐘 — channel ID 幾乎不會變
    [`streamer:${streamerId}`],
    // null 本來就等同 miss（get 回 null 視為未命中），
    // 明確不寫入省掉無用寫入，也避免日後 get 語意改變時真的快取到 null
    { shouldCache: (value) => value !== null, schema: z.string().nullable() }
  );
}

/**
 * 取得實況主在指定期間的開台統計總覽
 * @param streamerId - 實況主 ID
 * @param range - 時間範圍 ('7d' | '30d' | '90d')
 * @returns 開台統計總覽
 */
export async function getStreamerSummary(
  streamerId: string,
  range: string = "30d"
): Promise<StreamerSummary> {
  const cacheKey = `streamer:${streamerId}:summary:${range}`;
  // 頻道尚未接回（登入背景 upsert 中）時的零值是佔位，
  // 不可快取 5 分鐘，否則頻道接回後 dashboard 仍顯示全 0。
  let channelMissing = false;
  return cacheManager.getOrSetWithTags(
    cacheKey,
    async () => {
      const now = new Date();
      const days = resolveRangeDays(range);
      const cutoffDate = rangeCutoffDate(now, days);

      const channelId = await getChannelIdByStreamerId(streamerId);

      if (!channelId) {
        channelMissing = true;
        return {
          range,
          totalStreamHours: 0,
          totalStreamSessions: 0,
          avgStreamDurationMinutes: 0,
          isEstimated: false,
        };
      }

      // 只計已結束（endedAt NOT NULL）的場次。直播中 session
      // 的 durationSeconds 尚未寫入，被算進場次但時長 0，平均時長會被低估。
      // 日/週序列採同一規則，與熱力圖（durationSeconds NOT NULL）及場次列表一致；
      // 不用 now-startedAt 估算，以免未正常關閉的殘留 session 時長無限成長。
      const rows = parseRawRows(
        "streamer-summary",
        streamerSummaryRowSchema,
        await prisma.$queryRaw(Prisma.sql`
        SELECT
          SUM(COALESCE("durationSeconds", 0))::float8 AS "totalSeconds",
          COUNT(*) AS "sessionCount"
        FROM stream_sessions
        WHERE "channelId" = ${channelId}
          AND "startedAt" >= ${cutoffDate}
          AND "endedAt" IS NOT NULL
      `)
      );

      const totalSeconds = toNumber(rows[0]?.totalSeconds);
      const totalStreamSessions = toNumber(rows[0]?.sessionCount);
      const totalStreamHours = Math.round((totalSeconds / 3600) * 10) / 10;
      const avgStreamDurationMinutes =
        totalStreamSessions > 0 ? Math.round(totalSeconds / 60 / totalStreamSessions) : 0;

      return {
        range,
        totalStreamHours,
        totalStreamSessions,
        avgStreamDurationMinutes,
        isEstimated: false,
      };
    },
    300, // 5 分鐘
    [`streamer:${streamerId}`],
    { shouldCache: () => !channelMissing, schema: streamerSummarySchema }
  );
}

/**
 * 取得實況主時間序列資料（每日或每週開台統計）
 * @param streamerId - 實況主 ID
 * @param range - 時間範圍 ('7d' | '30d' | '90d')
 * @param granularity - 時間粒度 ('day' | 'week')
 * @returns 時間序列資料
 */
export async function getStreamerTimeSeries(
  streamerId: string,
  range: string = "30d",
  granularity: "day" | "week" = "day"
): Promise<TimeSeriesResponse> {
  const cacheKey = `streamer:${streamerId}:timeseries:${range}:${granularity}`;
  let channelMissing = false; // 同 summary，佔位空值不快取
  return cacheManager.getOrSetWithTags(
    cacheKey,
    async () => {
      const now = new Date();
      const days = resolveRangeDays(range);
      // 與 summary/heatmap/game stats 共用 rangeCutoffDate 定義
      //（含今天 N 個 UTC 日曆日），同頁加總才對得上。
      const cutoffDate = rangeCutoffDate(now, days);
      // 週粒度 SQL 下界用 cutoff 所在週的週一：否則第一個 bucket 只統計
      // cutoff 那天到週日，但 key 標的是那週週一，第一根柱子會被低估。
      const queryCutoffDate = granularity === "week" ? startOfUTCWeek(cutoffDate) : cutoffDate;

      const channelId = await getChannelIdByStreamerId(streamerId);

      if (!channelId) {
        channelMissing = true;
        return {
          range,
          granularity,
          data: [],
        };
      }

      // 與 summary 一致，只計已結束場次（見 getStreamerSummary）
      if (granularity === "day") {
        const rows = parseRawRows(
          "streamer-timeseries-daily",
          timeSeriesAggregateRowSchema,
          await prisma.$queryRaw(Prisma.sql`
          SELECT
            "startedAt"::date AS "bucketDate",
            SUM(COALESCE("durationSeconds", 0))::float8 AS "totalSeconds",
            COUNT(*)::integer AS "sessionCount"
          FROM stream_sessions
          WHERE "channelId" = ${channelId}
            AND "startedAt" >= ${queryCutoffDate}
            AND "endedAt" IS NOT NULL
          GROUP BY "startedAt"::date
          ORDER BY "bucketDate" ASC
        `)
        );

        return buildDailyTimeSeries(rows, range, cutoffDate);
      }

      const rows = parseRawRows(
        "streamer-timeseries-weekly",
        timeSeriesAggregateRowSchema,
        await prisma.$queryRaw(Prisma.sql`
        SELECT
          date_trunc('week', "startedAt")::date AS "bucketDate",
          SUM(COALESCE("durationSeconds", 0))::float8 AS "totalSeconds",
          COUNT(*)::integer AS "sessionCount"
        FROM stream_sessions
        WHERE "channelId" = ${channelId}
          AND "startedAt" >= ${queryCutoffDate}
          AND "endedAt" IS NOT NULL
        GROUP BY date_trunc('week', "startedAt")::date
        ORDER BY "bucketDate" ASC
      `)
      );

      return buildWeeklyTimeSeries(rows, range, cutoffDate, now);
    },
    300, // 5 分鐘
    [`streamer:${streamerId}`],
    { shouldCache: () => !channelMissing, schema: timeSeriesResponseSchema }
  );
}

function buildDailyTimeSeries(
  rows: TimeSeriesAggregateRow[],
  range: string,
  startDate: Date
): TimeSeriesResponse {
  const dataMap = new Map<string, { totalSeconds: number; count: number }>();

  // 從 cutoff（UTC 午夜）起算，剛好 days 個點、最後一點是今天。
  // 不再用 ceil((end-start)/DAY)：cutoff 是「現在的時刻」時，第一天只剩一部分。
  const dayCount = resolveRangeDays(range);
  for (let i = 0; i < dayCount; i++) {
    const date = new Date(startDate.getTime() + i * DAY_MS);
    const dateKey = toUtcDateKey(date);
    dataMap.set(dateKey, { totalSeconds: 0, count: 0 });
  }

  for (const row of rows) {
    const dateKey = toDateKey(row.bucketDate);
    if (!dataMap.has(dateKey)) continue;
    dataMap.set(dateKey, {
      totalSeconds: toNumber(row.totalSeconds),
      count: toNumber(row.sessionCount),
    });
  }

  const data: TimeSeriesDataPoint[] = Array.from(dataMap.entries())
    .map(([date, stats]) => ({
      date,
      totalHours: Math.round((stats.totalSeconds / 3600) * 10) / 10,
      sessionCount: stats.count,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    range,
    granularity: "day",
    data,
  };
}

function getWeekStartIso(date: Date): string {
  return toUtcDateKey(startOfUTCWeek(date));
}

function buildWeeklyTimeSeries(
  rows: TimeSeriesAggregateRow[],
  range: string,
  startDate: Date,
  endDate: Date
): TimeSeriesResponse {
  const dataMap = new Map<string, { totalSeconds: number; count: number }>();

  // 從 cutoff 所在週的週一迭代到今天所在週的週一。
  // 週數用毫秒算（兩端都是週一 00:00 UTC，剛好是整數；7d 跨週一時 ceil
  // ((now-cutoff)/WEEK) 會算成 1，實際跨 2 週）。數字計數器迭代，不用 ISO
  // 字串比對當迴圈條件：測試把 toISOString mock 成常數時，字串比對會無限迴圈。
  const firstWeekStart = startOfUTCWeek(startDate);
  const lastWeekStart = startOfUTCWeek(endDate);
  const weekCount = Math.round((lastWeekStart.getTime() - firstWeekStart.getTime()) / WEEK_MS) + 1;
  for (let i = 0; i < weekCount; i++) {
    const date = new Date(firstWeekStart.getTime() + i * WEEK_MS);
    const weekKey = getWeekStartIso(date);
    if (!dataMap.has(weekKey)) {
      dataMap.set(weekKey, { totalSeconds: 0, count: 0 });
    }
  }

  for (const row of rows) {
    const weekKey = toDateKey(row.bucketDate);
    const existing = dataMap.get(weekKey);
    if (!existing) continue;
    existing.totalSeconds = toNumber(row.totalSeconds);
    existing.count = toNumber(row.sessionCount);
    dataMap.set(weekKey, existing);
  }

  const data: TimeSeriesDataPoint[] = Array.from(dataMap.entries())
    .map(([date, stats]) => ({
      date,
      totalHours: Math.round((stats.totalSeconds / 3600) * 10) / 10,
      sessionCount: stats.count,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    range,
    granularity: "week",
    data,
  };
}
