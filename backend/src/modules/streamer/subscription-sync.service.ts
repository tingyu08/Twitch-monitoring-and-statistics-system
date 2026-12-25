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

  // 第 6 輪審查 GJ：N 天含今天共 N 個日曆日，與 time-series 口徑一致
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

  // 第 6 輪審查 BU：cron（jobs/sync-subscriptions.job.ts -> revenueService）只寫
  // subscription_snapshots，從不寫 channel_daily_stats.subsTotal，以前趨勢圖讀後者
  // 所以永遠是空的。改讀 subscription_snapshots：totalSubscribers -> subsTotal，
  // subsDelta 用 LAG 取前一筆快照，只有前一筆剛好是前一天才算（沿用「相較前一日」
  // 語意，缺日回 null）；LAG 在內層對 cutoff 前一天起算，視窗第一天也能有 delta。
  // 日期一律以 UTC 取 YYYY-MM-DD（與 revenue 訂閱統計一致）。回傳欄位形狀不變。
  const lagStart = new Date(cutoffDate.getTime() - 24 * 60 * 60 * 1000);
  const snapshotRows = await prisma.$queryRaw<
    Array<{ snapshotDate: Date; subsTotal: number; subsDelta: number | null }>
  >`
    SELECT "snapshotDate", "subsTotal", "subsDelta"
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
        AND "snapshotDate" >= ${lagStart.toISOString()}
      WINDOW w AS (ORDER BY "snapshotDate" ASC)
    ) t
    WHERE "snapshotDate" >= ${cutoffDate.toISOString()}
    ORDER BY "snapshotDate" ASC
  `;

  let dataPoints: SubscriptionDataPoint[] = snapshotRows.map((row) => ({
    date: new Date(row.snapshotDate).toISOString().split("T")[0],
    subsTotal: Number(row.subsTotal),
    subsDelta: row.subsDelta == null ? null : Number(row.subsDelta),
  }));

  // 第 6 輪審查 BU/VJ：舊手動同步端點已移除，但 channel_daily_stats 可能留有
  // 歷史訂閱列；沒有任何 snapshot 時退回讀舊表，不破壞既有資料。
  if (dataPoints.length === 0) {
    const stats = await prisma.channelDailyStat.findMany({
      where: {
        channelId: channel.id,
        date: {
          gte: cutoffDate,
        },
        subsTotal: {
          not: null, // 只取有訂閱資料的記錄
        },
      },
      select: {
        date: true,
        subsTotal: true,
        subsDelta: true,
      },
      orderBy: {
        date: "asc",
      },
    });

    dataPoints = stats.map((stat) => ({
      date: stat.date.toISOString().split("T")[0], // YYYY-MM-DD
      subsTotal: stat.subsTotal,
      subsDelta: stat.subsDelta,
    }));
  }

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
