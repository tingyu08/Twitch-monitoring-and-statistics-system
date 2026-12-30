import { toUtcDateKey } from "../../utils/iso-date";
import { z } from "zod";

import { prisma } from "../../db/prisma";
import { parseRawRows } from "../../db/raw-rows";

export interface SubscriptionDataPoint {
  date: string; // ISO date string (YYYY-MM-DD)
  subsTotal: number | null;
  subsDelta: number | null;
}

export interface SubscriptionTrendResponse {
  range: string;
  data: SubscriptionDataPoint[];
  hasExactData: boolean;
  isEstimated: boolean;
  estimateSource: string;
  minDataDays: number;
  /** 累積快照天數（不限所選期間），與 minDataDays 比較 */
  currentDataDays: number;
  /** 所選期間內有快照的天數 */
  availableDays: number;
}

/**
 * 取得實況主訂閱趨勢資料
 * @param streamerId - 實況主 ID
 * @param range - 時間範圍 ('7d' | '30d' | '90d')
 * @returns 訂閱趨勢資料
 */
export async function getSubscriptionTrend(
  streamerId: string,
  range: string = "30d"
): Promise<SubscriptionTrendResponse> {
  // 1. 解析時間範圍
  const now = new Date();
  let days = 30;
  if (range === "7d") days = 7;
  if (range === "90d") days = 90;

  // N 天含今天共 N 個日曆日，與 time-series 口徑一致
  const cutoffDate = new Date(now);
  cutoffDate.setUTCHours(0, 0, 0, 0);
  cutoffDate.setUTCDate(cutoffDate.getUTCDate() - (days - 1));

  // 2. 取得實況主的頻道 ID
  const channel = await prisma.channel.findFirst({
    where: { streamerId },
  });

  if (!channel) {
    return {
      range,
      data: [],
      hasExactData: false,
      isEstimated: true,
      estimateSource: "daily_snapshot",
      minDataDays: 7,
      currentDataDays: 0,
      availableDays: 0,
    };
  }

  // 趨勢讀 subscription_snapshots：totalSubscribers -> subsTotal，
  // subsDelta 用 LAG 取前一筆快照，只有前一筆剛好是前一天才算（沿用「相較前一日」
  // 語意，缺日回 null）；LAG 在內層對 cutoff 前一天起算，視窗第一天也能有 delta。
  // 日期一律以 UTC 取 YYYY-MM-DD（與 revenue 訂閱統計一致）。回傳欄位形狀不變。
  const lagStart = new Date(cutoffDate.getTime() - 24 * 60 * 60 * 1000);
  // 每日一列，列數即累積天數。資料是否足夠必須看全部快照：只數所選
  // 期間的話，7 天範圍漏一天就不足 minDataDays，有數月資料也會提示不足。
  const currentDataDays = await prisma.subscriptionSnapshot.count({ where: { streamerId } });
  const snapshotRows = parseRawRows(
    "subscription-trend",
    z.object({
      snapshotDate: z.date(),
      subsTotal: z.number(),
      subsDelta: z.number().nullable(),
    }),
    await prisma.$queryRaw`
    SELECT "snapshotDate"::timestamp AS "snapshotDate", "subsTotal", "subsDelta"
    FROM (
      SELECT
        "snapshotDate",
        "totalSubscribers" AS "subsTotal",
        CASE
          WHEN LAG("snapshotDate") OVER w = "snapshotDate" - INTERVAL '1 day'
            THEN "totalSubscribers" - LAG("totalSubscribers") OVER w
          ELSE NULL
        END AS "subsDelta"
      FROM subscription_snapshots
      WHERE "streamerId" = ${streamerId}
        AND "snapshotDate" >= ${lagStart.toISOString().slice(0, 10)}::date
      WINDOW w AS (ORDER BY "snapshotDate" ASC)
    ) t
    WHERE "snapshotDate" >= ${cutoffDate.toISOString().slice(0, 10)}::date
    ORDER BY "snapshotDate" ASC
  `
  );

  const dataPoints: SubscriptionDataPoint[] = snapshotRows.map((row) => ({
    date: toUtcDateKey(new Date(row.snapshotDate)),
    subsTotal: Number(row.subsTotal),
    subsDelta: row.subsDelta == null ? null : Number(row.subsDelta),
  }));

  return {
    range,
    data: dataPoints,
    hasExactData: false, // 永遠是 false，因為是每日快照
    isEstimated: true, // 永遠是 true
    estimateSource: "daily_snapshot",
    minDataDays: 7, // 建議至少 7 天資料
    currentDataDays,
    availableDays: dataPoints.length,
  };
}
