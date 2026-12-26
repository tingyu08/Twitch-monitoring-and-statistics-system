import { Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { twurpleVideoService } from "../../services/twitch-video.service";
import { cacheManager } from "../../utils/cache-manager";
import { logger } from "../../utils/logger";
import { addUtcDays, startOfUtcDay, toUtcDateKey } from "../../utils/iso-date";
import { HourlyStatRange } from "../../types/db-values";

export interface StreamerSummary {
  totalStreamHours: number;
  totalStreamSessions: number;
  avgStreamDurationMinutes: number;
  range: string; // '7d' | '30d' | '90d'
  // ACE：必填——唯一產生點 getStreamerSummary 兩分支恆回 false，
  // 與 openapi.yaml required 及前端產生型別對齊（此前後端 optional
  // 與 yaml required 不一致）。channel 缺失佔位分支是否應回 true
  // 讓 UI dataSyncing 警告出現，屬產品決策、現況維持 false。
  isEstimated: boolean;
}

export interface TimeSeriesDataPoint {
  date: string; // ISO date string (YYYY-MM-DD)
  totalHours: number;
  sessionCount: number;
}

export interface TimeSeriesResponse {
  range: string;
  granularity: "day" | "week";
  data: TimeSeriesDataPoint[];
  // ABY：isEstimated 移除——恆 false 且前端無消費者（hook 只讀 data）。
}

export interface HeatmapCell {
  dayOfWeek: number; // 0=週日, 1=週一, ..., 6=週六
  hour: number; // 0-23
  value: number; // 開台時數
}

export interface HeatmapResponse {
  range: string;
  data: HeatmapCell[];
  // ABY：isEstimated 移除——恆 false 且前端無消費者（hook 只讀 data）。
}

interface HeatmapAggregateRow {
  dayOfWeek: number;
  hour: number;
  totalHours: number | string;
  updatedAt: string | Date;
}

interface StreamerSummaryRow {
  totalSeconds: number | bigint | string | null;
  sessionCount: number | bigint | string | null;
}

interface TimeSeriesAggregateRow {
  // 注意：Prisma 的 $queryRaw 會把 Postgres date 欄位反序列化成 JS Date
  //（UTC 午夜），不是字串；型別要反映實際回傳值。
  bucketDate: string | Date;
  totalSeconds: number | bigint | string | null;
  sessionCount: number | bigint | string | null;
}

// 直接拿 Date 當 Map key 永遠比對不到字串 key，
// 整段 time-series 會全是 0。先正規化成 YYYY-MM-DD 字串。
function toDateKey(value: string | Date): string {
  if (value instanceof Date) {
    return toUtcDateKey(value);
  }
  return value.slice(0, 10);
}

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

/** 僅供測試重設節流狀態。 */
export function resetHeatmapWarnThrottleForTests(): void {
  heatmapWarnLastLoggedAt.clear();
}

function resolveRangeDays(range: string): number {
  if (range === HourlyStatRange.DAYS_7) return 7;
  if (range === HourlyStatRange.DAYS_90) return 90;
  return 30;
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

/**
 * ADQ（rescore-2 #7）：同頁 range（7d/30d/90d）統一定義——含今天共
 * days 個完整 UTC 日曆日，cutoff 為今天 UTC 午夜往前 (days-1) 天。
 * summary、每日 timeSeries、heatmap、game stats 共用，總覽與每日圖
 * 場次數加總恆等（時數差在每日圖逐日四捨五入 0.1 小時內）。舊版
 * summary/heatmap/game 用滾動視窗 now-days*24h，與每日圖對不上；
 * 新視窗平均短半天，上線後總覽數字一次性變小屬預期。week 粒度
 * 仍往前對齊週一（整週 bucket，涵蓋天數依星期幾而定），不在此定義內。
 */
function rangeCutoffDate(now: Date, days: number): Date {
  return startOfUtcDay(addUtcDays(now, -(days - 1)));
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
    { shouldCache: (value) => value !== null }
  );
}

// ABN：maxValue/minValue 前端無消費者（ABJ 移除最後的 prop/回傳），
// 合約一併移除；需要極值時由 data cells 自行計算。ABY：isEstimated
// 同理移除（恆 false、無消費者），timeSeries 亦同。
function buildHeatmapResponseFromCells(range: string, cells: HeatmapCell[]): HeatmapResponse {
  return {
    range,
    data: cells,
  };
}

interface HeatmapSqlRow {
  dayOfWeek: number | bigint | string;
  hour: number | bigint | string;
  totalHours: number | bigint | string;
}

async function buildHeatmapFromSessionsSql(
  channelId: string,
  cutoffDate: Date,
  range: string
): Promise<HeatmapResponse> {
  const rows = await prisma.$queryRaw<HeatmapSqlRow[]>(Prisma.sql`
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
  `);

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
    const endedRows = await prisma.$queryRaw<Array<{ maxUpdatedAt: Date | string | null }>>(
      Prisma.sql`
        SELECT MAX("updatedAt") AS "maxUpdatedAt"
        FROM stream_sessions
        WHERE "channelId" = ${channelId}
          AND "startedAt" >= ${cutoffDate}
          AND "endedAt" IS NOT NULL
      `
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
      const rows = await prisma.$queryRaw<StreamerSummaryRow[]>(Prisma.sql`
        SELECT
          SUM(COALESCE("durationSeconds", 0))::float8 AS "totalSeconds",
          COUNT(*) AS "sessionCount"
        FROM stream_sessions
        WHERE "channelId" = ${channelId}
          AND "startedAt" >= ${cutoffDate}
          AND "endedAt" IS NOT NULL
      `);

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
    { shouldCache: () => !channelMissing }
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
      // ADQ：與 summary/heatmap/game stats 共用 rangeCutoffDate 定義
      //（含今天 N 個完整 UTC 日曆日），同頁加總才對得上。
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
        const rows = await prisma.$queryRaw<TimeSeriesAggregateRow[]>(Prisma.sql`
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
        `);

        return buildDailyTimeSeries(rows, range, cutoffDate);
      }

      const rows = await prisma.$queryRaw<TimeSeriesAggregateRow[]>(Prisma.sql`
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
      `);

      return buildWeeklyTimeSeries(rows, range, cutoffDate, now);
    },
    300, // 5 分鐘
    [`streamer:${streamerId}`],
    { shouldCache: () => !channelMissing }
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
    const dateKey = date.toISOString().split("T")[0];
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
  return startOfUTCWeek(date).toISOString().split("T")[0];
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
    warnHeatmapThrottled("sql", "heatmap SQL 聚合失敗，改用 fallback 計算", error);
    response = await buildHeatmapFromSessionsFallback(channel.id, cutoffDate, range);
  }
  await persistHeatmapAggregate(channel.id, range, response.data, heatmapAsOf);
  return response;
}

export interface GameStats {
  gameName: string;
  totalHours: number;
  avgViewers: number;
  peakViewers: number;
  streamCount: number;
  percentage: number;
}

interface GameStatsRow {
  gameName: string;
  totalSeconds: number | bigint | string | null;
  weightedViewersSum: number | bigint | string | null;
  peakViewers: number | bigint | string | null;
  streamCount: number | bigint | string | null;
}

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

function toNumber(
  value: number | bigint | string | { toNumber?: () => number } | null | undefined
): number {
  // SUM(bigint) 回 numeric，Prisma 轉 Decimal 物件
  if (value && typeof value === "object" && typeof value.toNumber === "function") {
    const parsed = value.toNumber();
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

async function getGameStatsByChannelId(
  channelId: string,
  cutoffDate: Date,
  endDateExclusive?: Date
): Promise<GameStats[]> {
  const rows = await prisma.$queryRaw<GameStatsRow[]>(Prisma.sql`
    SELECT
      COALESCE(NULLIF(category, ''), 'Uncategorized') AS "gameName", -- UY：空字串=未分類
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
  `);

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
  let channelMissing = false; // 同 summary，佔位空值不快取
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
    { shouldCache: () => !channelMissing }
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
  // 掛 channel: tag，JC 開台/下播失效能一起清到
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
    [`channel:${channelId}`]
  );
}

export interface ViewerTrendPoint {
  /** StreamSession id，供 stream-hourly?sessionId= 精準查詢 */
  sessionId: string;
  date: string;
  title: string;
  avgViewers: number;
  peakViewers: number;
  durationHours: number;
  category: string;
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
  // 掛 channel: tag，JC 開台/下播失效能一起清到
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
    [`channel:${channelId}`]
  );
}

// ========== Story 6.4 Helpers ==========

// 首頁空清單時請求內同步呼叫 Twitch。原本節流 key 要等 sync 完才寫，
// 同一實況主的並行首頁請求（多分頁、重整、前後台同時開）會各自打一輪 Twitch 分頁 API。
// 改為：sync 開始前就寫節流 key（失敗也不會每個請求重打），且依 kind+streamerId 合併
// in-flight sync——並行請求共用同一個 promise，結束後各自重查 DB。
const CONTENT_SYNC_THROTTLE_SECONDS = 120;
const inFlightContentSyncs = new Map<string, Promise<boolean>>();

/** 回傳 true 表示有實際跑過（或等到）一次 sync，呼叫端應重查 DB。 */
async function syncContentOnFirstEmptyPage(
  kind: "videos" | "clips",
  streamerId: string,
  sync: (twitchUserId: string, streamerId: string) => Promise<unknown>
): Promise<boolean> {
  const inFlightKey = `${kind}:${streamerId}`;
  const existing = inFlightContentSyncs.get(inFlightKey);
  if (existing) {
    return existing;
  }

  const syncThrottleKey = `streamer:${streamerId}:${kind}:sync-attempted`;
  if (cacheManager.get<boolean>(syncThrottleKey)) {
    return false;
  }
  cacheManager.set(syncThrottleKey, true, CONTENT_SYNC_THROTTLE_SECONDS);

  const promise = (async (): Promise<boolean> => {
    const streamer = await prisma.streamer.findUnique({
      where: { id: streamerId },
      select: { twitchUserId: true },
    });
    if (!streamer?.twitchUserId) {
      return false;
    }
    try {
      await sync(streamer.twitchUserId, streamerId);
    } catch (error) {
      // sync 失敗維持頁面 200 空清單（節流 key 已寫，不會連打）
      logger.warn("StreamerService", `Content sync failed (${kind})`, error);
      return false;
    }
    return true;
  })().finally(() => {
    inFlightContentSyncs.delete(inFlightKey);
  });
  inFlightContentSyncs.set(inFlightKey, promise);
  return promise;
}

export async function getStreamerVideos(streamerId: string, limit = 20, page = 1) {
  const skip = (page - 1) * limit;
  const fetchVideos = () =>
    Promise.all([
      prisma.video.findMany({
        where: { streamerId },
        // 唯一次排序鍵，避免 offset 分頁同值重複/漏項
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        select: {
          id: true,
          twitchVideoId: true,
          title: true,
          description: true,
          url: true,
          thumbnailUrl: true,
          viewCount: true,
          duration: true,
          language: true,
          type: true,
          createdAt: true,
          publishedAt: true,
        },
        take: limit,
        skip,
      }),
      prisma.video.count({ where: { streamerId } }),
    ]);

  let [data, total] = await fetchVideos();

  // 合併並行 sync、sync 前先寫節流 key（見 syncContentOnFirstEmptyPage）
  if (page === 1 && total === 0) {
    const synced = await syncContentOnFirstEmptyPage("videos", streamerId, (twitchUserId, id) =>
      twurpleVideoService.syncVideos(twitchUserId, id)
    );
    if (synced) {
      [data, total] = await fetchVideos();
    }
  }

  return { data, total, page, totalPages: Math.ceil(total / limit) };
}

export async function getStreamerClips(streamerId: string, limit = 20, page = 1) {
  const skip = (page - 1) * limit;
  const fetchClips = () =>
    Promise.all([
      prisma.clip.findMany({
        where: { streamerId },
        // 唯一次排序鍵（同觀看數剪輯很多）
        orderBy: [{ viewCount: "desc" }, { id: "asc" }],
        select: {
          id: true,
          twitchClipId: true,
          creatorName: true,
          title: true,
          url: true,
          embedUrl: true,
          thumbnailUrl: true,
          viewCount: true,
          duration: true,
          createdAt: true,
        },
        take: limit,
        skip,
      }),
      prisma.clip.count({ where: { streamerId } }),
    ]);

  let [data, total] = await fetchClips();

  // 合併並行 sync、sync 前先寫節流 key（見 syncContentOnFirstEmptyPage）
  if (page === 1 && total === 0) {
    const synced = await syncContentOnFirstEmptyPage("clips", streamerId, (twitchUserId, id) =>
      twurpleVideoService.syncClips(twitchUserId, id)
    );
    if (synced) {
      [data, total] = await fetchClips();
    }
  }

  return { data, total, page, totalPages: Math.ceil(total / limit) };
}
