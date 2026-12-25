import type {
  BitsRevenueDataPoint,
  RevenueOverviewData,
  SubscriptionRevenueDataPoint,
} from "@/lib/api/revenue";

/**
 * 收益圖表聚合純函式（第 6 輪審查 WD / TEST-5）。
 *
 * 原本內嵌在 SubscriptionStats / BitsStats / RevenueOverview 元件裡，
 * 頁面測試把圖表 mock 掉就完全測不到；抽成純函式單獨測，元件只負責
 * 把結果排版。回傳型別與遷移前一致（growthRate 仍是 string，畫面
 * 「+0%」不會變「+0.0%」）。
 */

/** 訂閱成長率（首尾 totalSubscribers）；無資料或首值 <= 0 回 "0"。 */
export function subscriptionGrowthRate(data: SubscriptionRevenueDataPoint[]): string {
  const latestData = data[data.length - 1];
  const firstData = data[0];
  if (!latestData || !firstData || firstData.totalSubscribers <= 0) return "0";
  const rate = (
    ((latestData.totalSubscribers - firstData.totalSubscribers) / firstData.totalSubscribers) *
    100
  ).toFixed(1);
  // WD：微幅負成長捨入成 "-0.0" 時畫面會顯示 "+-0.0%"（>= 0 判斷為真
  // 又帶負號），正規化成 "0.0"。
  return rate === "-0.0" ? "0.0" : rate;
}

export interface BitsSummary {
  totalBits: number;
  /** Bits 估算收益（1 Bit = $0.01，與後端估算一致）。 */
  totalRevenue: number;
  totalEvents: number;
}

export function summarizeBits(data: BitsRevenueDataPoint[]): BitsSummary {
  const totalBits = data.reduce((sum, d) => sum + d.totalBits, 0);
  return {
    totalBits,
    totalRevenue: totalBits * 0.01,
    totalEvents: data.reduce((sum, d) => sum + d.eventCount, 0),
  };
}

export interface RevenueSlice {
  /** 對應 streamer.revenue 翻譯 key，由元件翻譯（函式不收 labels）。 */
  key: "subscriptions" | "bits";
  value: number;
}

export interface RevenueBreakdown {
  /** 餅圖切片（value <= 0 的來源不畫，與遷移前 filter 一致）。 */
  slices: RevenueSlice[];
  subPercentage: string;
  bitsPercentage: string;
}

export function revenueBreakdown(data: RevenueOverviewData): RevenueBreakdown {
  const allSlices: RevenueSlice[] = [
    { key: "subscriptions", value: data.subscriptions.estimatedMonthlyRevenue },
    { key: "bits", value: data.bits.estimatedRevenue },
  ];
  const slices = allSlices.filter((item) => item.value > 0);

  // totalEstimatedRevenue 為 0 時以 1 防除零（百分比顯示 0.0）。
  const totalRevenue = data.totalEstimatedRevenue || 1;
  return {
    slices,
    subPercentage: ((data.subscriptions.estimatedMonthlyRevenue / totalRevenue) * 100).toFixed(1),
    bitsPercentage: ((data.bits.estimatedRevenue / totalRevenue) * 100).toFixed(1),
  };
}
