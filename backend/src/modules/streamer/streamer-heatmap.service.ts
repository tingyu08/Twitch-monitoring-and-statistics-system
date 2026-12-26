// heatmap 聚合/降級/持久化，自 streamer.service.ts 拆出。
import { Prisma, type ChannelHourlyStat } from "@prisma/client";
import { z } from "zod";

import { parseRawRows } from "../../db/raw-rows";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { HourlyStatRange } from "../../types/db-values";
import { rangeCutoffDate } from "./streamer.helpers";
import type { HeatmapCell, HeatmapResponse } from "./streamer.types";

type HeatmapAggregateRow = Pick<
  ChannelHourlyStat,
  "dayOfWeek" | "hour" | "totalHours" | "updatedAt"
>;

const HEATMAP_AGGREGATE_MAX_AGE_MS = 10 * 60 * 1000;

// heatmap 的降級路徑（讀/寫聚合表、SQL 改走 fallback）以前空 catch
// 吞錯，聚合表壞掉或 SQL 出錯完全看不到。改為記 warn，同一種失敗每分鐘最多一行，
// 避免每次請求都洗版。
const HEATMAP_WARN_INTERVAL_MS = 60_000;
const heatmapWarnLastLoggedAt = new Map<string, number>();

function warnHeatmapThrottled(kind: string, message: string, error: unknown): void {
  const now = Date.now();
  const last = heatmapWarnLastLoggedAt.get(kind) ?? 0;
  if (now - last < HEATMAP_WARN_INTERVAL_MS) return;
  heatmapWarnLastLoggedAt.set(kind, now);
  logger.warn("StreamerHeatmap", message, error);
}

// 主 SQL 失敗改走 JS fallback 時結果數值相同，
// 測試只斷言數值的話 SQL 壞掉仍全綠。計數器讓 fallback 觸發可觀測：
// pg 整合測試斷言主路徑期間計數不增，單元測試斷言強制失敗時遞增。
let heatmapSqlFallbackCount = 0;

/** 僅供測試讀取主 SQL fallback 觸發次數。 */
export function getHeatmapSqlFallbackCountForTests(): number {
  return heatmapSqlFallbackCount;
}

/** 僅供測試重設節流狀態與 fallback 計數。 */
export function resetHeatmapWarnThrottleForTests(): void {
  heatmapWarnLastLoggedAt.clear();
  heatmapSqlFallbackCount = 0;
}

// maxValue/minValue 前端無消費者（移除最後的 prop/回傳），
// 合約一併移除；需要極值時由 data cells 自行計算。isEstimated
// 同理移除（恆 false、無消費者），timeSeries 亦同。
function buildHeatmapResponseFromCells(range: string, cells: HeatmapCell[]): HeatmapResponse {
  return {
    range,
    data: cells,
  };
}

// EXTRACT(...)::integer 回 number、SUM(...)::float8 回 number。
const heatmapSqlRowSchema = z.object({
  dayOfWeek: z.number(),
  hour: z.number(),
  totalHours: z.number(),
});

async function buildHeatmapFromSessionsSql(
  channelId: string,
  cutoffDate: Date,
  range: string
): Promise<HeatmapResponse> {
  const rows = parseRawRows(
    "heatmap-sessions",
    heatmapSqlRowSchema,
    await prisma.$queryRaw(Prisma.sql`
    WITH RECURSIVE expanded("sessionId", "bucketStart", "endedAt") AS (
      SELECT
        id,
        "startedAt"::timestamp,
        ("startedAt" + ("durationSeconds" || ' seconds')::interval)::timestamp
      FROM stream_sessions
      WHERE "channelId" = ${channelId}
        AND "startedAt" >= ${cutoffDate}
        AND "durationSeconds" IS NOT NULL
        AND "durationSeconds" > 0
      UNION ALL
      SELECT
        "sessionId",
        date_trunc('hour', "bucketStart") + interval '1 hour',
        "endedAt"
      FROM expanded
      WHERE date_trunc('hour', "bucketStart") + interval '1 hour' < "endedAt"
    ),
    hourly AS (
      SELECT
        EXTRACT(DOW FROM "bucketStart")::integer AS "dayOfWeek",
        EXTRACT(HOUR FROM "bucketStart")::integer AS hour,
        EXTRACT(EPOCH FROM (
          LEAST("endedAt", date_trunc('hour', "bucketStart") + interval '1 hour')
          - GREATEST("bucketStart", date_trunc('hour', "bucketStart"))
        )) / 3600.0 AS "durationHours"
      FROM expanded
    )
    SELECT "dayOfWeek", hour, SUM("durationHours")::float8 AS "totalHours"
    FROM hourly
    GROUP BY "dayOfWeek", hour
  `)
  );

  const matrix = new Map<string, number>();
  for (let day = 0; day < 7; day++) {
    for (let hour = 0; hour < 24; hour++) {
      matrix.set(`${day}-${hour}`, 0);
    }
  }

  for (const row of rows) {
    const day = Number(row.dayOfWeek);
    const hour = Number(row.hour);
    const hours = Number(row.totalHours);
    if (!Number.isFinite(day) || !Number.isFinite(hour) || !Number.isFinite(hours)) {
      continue;
    }
    matrix.set(`${day}-${hour}`, Math.round(hours * 10) / 10);
  }

  const data: HeatmapCell[] = [];
  for (let day = 0; day < 7; day++) {
    for (let hour = 0; hour < 24; hour++) {
      data.push({
        dayOfWeek: day,
        hour,
        value: matrix.get(`${day}-${hour}`) || 0,
      });
    }
  }

  return buildHeatmapResponseFromCells(range, data);
}

async function buildHeatmapFromSessionsFallback(
  channelId: string,
  cutoffDate: Date,
  range: string
): Promise<HeatmapResponse> {
  const sessions = await prisma.streamSession.findMany({
    where: {
      channelId,
      startedAt: { gte: cutoffDate },
      durationSeconds: { not: null },
    },
    select: {
      startedAt: true,
      durationSeconds: true,
    },
  });

  const matrix = new Map<string, number>();
  for (let day = 0; day < 7; day++) {
    for (let hour = 0; hour < 24; hour++) {
      matrix.set(`${day}-${hour}`, 0);
    }
  }

  for (const session of sessions) {
    let remainingSeconds = session.durationSeconds ?? 0;
    if (remainingSeconds <= 0) {
      continue;
    }

    let cursor = new Date(session.startedAt);

    while (remainingSeconds > 0) {
      const dayOfWeek = cursor.getUTCDay();
      const hour = cursor.getUTCHours();

      const hourEnd = new Date(cursor);
      hourEnd.setUTCMinutes(0, 0, 0);
      hourEnd.setUTCHours(hour + 1);

      const maxSegmentSeconds = Math.max(
        1,
        Math.floor((hourEnd.getTime() - cursor.getTime()) / 1000)
      );
      const segmentSeconds = Math.min(remainingSeconds, maxSegmentSeconds);

      const key = `${dayOfWeek}-${hour}`;
      const current = matrix.get(key) || 0;
      matrix.set(key, current + segmentSeconds / 3600);

      remainingSeconds -= segmentSeconds;
      cursor = hourEnd;
    }
  }

  const data: HeatmapCell[] = [];
  for (let day = 0; day < 7; day++) {
    for (let hour = 0; hour < 24; hour++) {
      data.push({
        dayOfWeek: day,
        hour,
        value: Math.round((matrix.get(`${day}-${hour}`) || 0) * 10) / 10,
      });
    }
  }

  return buildHeatmapResponseFromCells(range, data);
}

async function loadHeatmapAggregate(
  channelId: string,
  range: string,
  cutoffDate: Date
): Promise<HeatmapResponse | null> {
  try {
    const rows = await prisma.$queryRaw<HeatmapAggregateRow[]>(Prisma.sql`
      SELECT "dayOfWeek", hour, "totalHours", "updatedAt"
      FROM channel_hourly_stats
      WHERE "channelId" = ${channelId}
        AND "range" = ${range}
      ORDER BY "dayOfWeek" ASC, hour ASC
    `);

    if (rows.length !== 7 * 24) {
      return null;
    }

    const latestUpdatedAt = rows.reduce<number>((max, row) => {
      const ts =
        row.updatedAt instanceof Date ? row.updatedAt.getTime() : new Date(row.updatedAt).getTime();
      return Number.isFinite(ts) ? Math.max(max, ts) : max;
    }, 0);

    if (!latestUpdatedAt || Date.now() - latestUpdatedAt > HEATMAP_AGGREGATE_MAX_AGE_MS) {
      return null;
    }

    // 聚合表是持久化快取，只看年齡會舊到 10 分鐘。比已結束場次的
    // MAX(updatedAt)（非 endedAt：往回填 endedAt 的值早於聚合、抓不到；
    // updatedAt 是寫入時間）。live 場次每輪 poll 都刷新 updatedAt，必須
    // 以 endedAt IS NOT NULL 排除。限制：重開場次離開 ended 集合、刪除
    // 場次都抓不到，最多舊 10 分鐘；raw SQL 改 durationSeconds 須同步 updatedAt。
    const endedRows = parseRawRows(
      "heatmap-max-updated-at",
      z.object({ maxUpdatedAt: z.date().nullable() }),
      await prisma.$queryRaw(
        Prisma.sql`
        SELECT MAX("updatedAt") AS "maxUpdatedAt"
        FROM stream_sessions
        WHERE "channelId" = ${channelId}
          AND "startedAt" >= ${cutoffDate}
          AND "endedAt" IS NOT NULL
      `
      )
    );
    const maxUpdatedRaw = endedRows?.[0]?.maxUpdatedAt;
    const maxUpdated = maxUpdatedRaw ? new Date(maxUpdatedRaw).getTime() : 0;
    if (Number.isFinite(maxUpdated) && maxUpdated > latestUpdatedAt) {
      return null;
    }

    const data: HeatmapCell[] = rows.map((row) => ({
      dayOfWeek: row.dayOfWeek,
      hour: row.hour,
      value: Math.round(Number(row.totalHours) * 10) / 10,
    }));

    return buildHeatmapResponseFromCells(range, data);
  } catch (error) {
    warnHeatmapThrottled("loadAggregate", "讀取 heatmap 聚合表失敗，改為即時計算", error);
    return null;
  }
}

async function persistHeatmapAggregate(
  channelId: string,
  range: string,
  cells: HeatmapCell[],
  // updatedAt 用讀場次前的時刻，否則讀後結束的場次被舊矩陣蓋過
  asOf: Date
): Promise<void> {
  try {
    const values = cells.map(
      (cell) =>
        Prisma.sql`(${channelId}, ${cell.dayOfWeek}, ${cell.hour}, ${cell.value}, ${range}, ${asOf})`
    );

    await prisma.$executeRaw(Prisma.sql`
      INSERT INTO channel_hourly_stats (
        "channelId",
        "dayOfWeek",
        hour,
        "totalHours",
        "range",
        "updatedAt"
      )
      VALUES ${Prisma.join(values)}
      ON CONFLICT("channelId", "dayOfWeek", hour, "range") DO UPDATE SET
        "totalHours" = excluded."totalHours",
        "updatedAt" = excluded."updatedAt"
    `);
  } catch (error) {
    // 聚合表不存在或寫入失敗時，不影響主流程
    warnHeatmapThrottled("persistAggregate", "寫入 heatmap 聚合表失敗", error);
  }
}

/**
 * 取得 Heatmap 資料（一週 × 24 小時的開台分布）
 * @param streamerId - 實況主 ID
 * @param range - 時間範圍 ('7d' | '30d' | '90d')
 * @returns Heatmap 資料
 */
export async function getStreamerHeatmap(
  streamerId: string,
  range: string = HourlyStatRange.DAYS_30
): Promise<HeatmapResponse> {
  const now = new Date();
  let days = 30;
  if (range === HourlyStatRange.DAYS_7) days = 7;
  if (range === HourlyStatRange.DAYS_90) days = 90;

  const cutoffDate = rangeCutoffDate(now, days);

  const channel = await prisma.channel.findFirst({
    where: { streamerId },
  });

  if (!channel) {
    return buildHeatmapResponseFromCells(range, []);
  }

  // 先讀取預聚合結果（命中則直接回傳）
  const aggregated = await loadHeatmapAggregate(channel.id, range, cutoffDate);
  if (aggregated) {
    return aggregated;
  }

  const heatmapAsOf = new Date(Date.now() - 10_000); // 10 秒容差
  let response: HeatmapResponse;
  try {
    response = await buildHeatmapFromSessionsSql(channel.id, cutoffDate, range);
  } catch (error) {
    heatmapSqlFallbackCount += 1;
    warnHeatmapThrottled("sql", "heatmap SQL 聚合失敗，改用 fallback 計算", error);
    response = await buildHeatmapFromSessionsFallback(channel.id, cutoffDate, range);
  }
  await persistHeatmapAggregate(channel.id, range, response.data, heatmapAsOf);
  return response;
}
