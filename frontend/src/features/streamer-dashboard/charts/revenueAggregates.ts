import type {
  BitsRevenueDataPoint,
  RevenueOverviewData,
  SubscriptionRevenueDataPoint,
} from "@/lib/api/revenue";

/**
 * 收益圖表聚合純函式。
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
  // 微幅負成長捨入成 "-0.0" 時畫面會顯示 "+-0.0%"（>= 0 判斷為真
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
  /** 餅圖切片（value <= 0 的來源不畫；無法折算時為空、不畫餅圖）。 */
  slices: RevenueSlice[];
  /** 無法折算（monthToDate 缺欄或 subscriptionRevenue null）時為 null，畫面顯示「—」。 */
  subPercentage: string | null;
  bitsPercentage: string | null;
}

/**
 * 佔比同期間計算：本月至今訂閱折算 vs 本月至今 Bits。
 * 舊算法拿整月訂閱費率比本月至今 Bits，月初 Bits 佔比偏低。
 * 缺 monthToDate（舊後端）或本月無快照（null）時不退回舊
 * 算法——那等於把混用期間帶回來；回 null 佔比、空切片，
 * 由畫面標示無法折算、總額僅含 Bits。
 */
export function revenueBreakdown(data: RevenueOverviewData): RevenueBreakdown {
  const monthToDate = data.monthToDate;
  const subRevenue = monthToDate?.subscriptionRevenue;
  if (!monthToDate || subRevenue === null || subRevenue === undefined) {
    return { slices: [], subPercentage: null, bitsPercentage: null };
  }
  const allSlices: RevenueSlice[] = [
    { key: "subscriptions", value: subRevenue },
    { key: "bits", value: data.bits.estimatedRevenue },
  ];
  const slices = allSlices.filter((item) => item.value > 0);

  // totalRevenue 為 0 時以 1 防除零（百分比顯示 0.0）。
  const totalRevenue = monthToDate.totalRevenue || 1;
  return {
    slices,
    subPercentage: ((subRevenue / totalRevenue) * 100).toFixed(1),
    bitsPercentage: ((data.bits.estimatedRevenue / totalRevenue) * 100).toFixed(1),
  };
}
