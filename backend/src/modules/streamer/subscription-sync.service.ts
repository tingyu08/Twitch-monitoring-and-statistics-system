import { toUtcDateKey } from "../../utils/iso-date";
import { prisma } from "../../db/prisma";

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
  currentDataDays: number;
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

  // cron（jobs/sync-subscriptions.job.ts -> revenueService）只寫
  // subscription_snapshots，從不寫 channel_daily_stats.subsTotal，以前趨勢圖讀後者
  // 所以永遠是空的。改讀 subscription_snapshots：totalSubscribers -> subsTotal，
  // subsDelta 用 LAG 取前一筆快照，只有前一筆剛好是前一天才算（沿用「相較前一日」
  // 語意，缺日回 null）；LAG 在內層對 cutoff 前一天起算，視窗第一天也能有 delta。
  // 日期一律以 UTC 取 YYYY-MM-DD（與 revenue 訂閱統計一致）。回傳欄位形狀不變。
  const lagStart = new Date(cutoffDate.getTime() - 24 * 60 * 60 * 1000);
  const snapshotRows = await prisma.$queryRaw<
    Array<{ snapshotDate: Date; subsTotal: number; subsDelta: number | null }>
  >`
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
  `;

  const dataPoints: SubscriptionDataPoint[] = snapshotRows.map((row) => ({
    date: toUtcDateKey(new Date(row.snapshotDate)),
    subsTotal: Number(row.subsTotal),
    subsDelta: row.subsDelta == null ? null : Number(row.subsDelta),
  }));

  // channel_daily_stats 舊訂閱列 fallback 已移除（該表停寫、
  // @@ignore，刪表待下一批）；歷史 subsTotal 處置（遷移或捨棄）須先依
  // migrations README 盤點筆數/日期再由使用者決定，不直接遷入 snapshots
  //（tier 全 0 的列會污染收益總覽/趨勢/CSV）。匯出仍以 raw SQL 保留舊列。

  // 5. 計算實際可用天數
  const availableDays = dataPoints.length;

  return {
    range,
    data: dataPoints,
    hasExactData: false, // 永遠是 false，因為是每日快照
    isEstimated: true, // 永遠是 true
    estimateSource: "daily_snapshot",
    minDataDays: 7, // 建議至少 7 天資料
    currentDataDays: availableDays,
    availableDays,
  };
}
