import { revenueBreakdown, subscriptionGrowthRate, summarizeBits } from "../revenueAggregates";
import type {
  BitsRevenueDataPoint,
  RevenueOverviewData,
  SubscriptionRevenueDataPoint,
} from "@/lib/api/revenue";

// 圖表聚合邏輯原內嵌元件、頁面測試 mock 圖表
// 就測不到；抽純函式後在此單獨驗證邊界。

function subPoint(totalSubscribers: number): SubscriptionRevenueDataPoint {
  return {
    date: "2026-03-10",
    tier1Count: totalSubscribers,
    tier2Count: 0,
    tier3Count: 0,
    totalSubscribers,
    estimatedRevenue: 0,
  };
}

function bitsPoint(totalBits: number, eventCount: number): BitsRevenueDataPoint {
  return { date: "2026-03-10", totalBits, estimatedRevenue: totalBits * 0.01, eventCount };
}

function overview(subRevenue: number, bitsRevenue: number, total: number): RevenueOverviewData {
  return {
    subscriptions: {
      current: 10,
      estimatedMonthlyRevenue: subRevenue,
      tier1: 10,
      tier2: 0,
      tier3: 0,
    },
    bits: { totalBits: 100, estimatedRevenue: bitsRevenue, eventCount: 2 },
    totalEstimatedRevenue: total,
    monthToDate: {
      startDate: "2026-03-01",
      endDate: "2026-03-15",
      days: 15,
      snapshotDays: 15,
      subscriptionRevenue: subRevenue,
      totalRevenue: total,
    },
  };
}

describe("subscriptionGrowthRate", () => {
  it("空陣列回 0（不帶小數，畫面顯示 +0%）", () => {
    expect(subscriptionGrowthRate([])).toBe("0");
  });

  it("首值為 0 時不除零、回 0", () => {
    expect(subscriptionGrowthRate([subPoint(0), subPoint(50)])).toBe("0");
  });

  it("單點成長率為 0.0", () => {
    expect(subscriptionGrowthRate([subPoint(100)])).toBe("0.0");
  });

  it("正成長與負成長（避開剛好 .x5 的捨入邊界）", () => {
    expect(subscriptionGrowthRate([subPoint(200), subPoint(260)])).toBe("30.0");
    expect(subscriptionGrowthRate([subPoint(200), subPoint(150)])).toBe("-25.0");
    expect(subscriptionGrowthRate([subPoint(300), subPoint(310)])).toBe("3.3");
  });

  it("微幅負成長捨入成 -0.0 時正規化為 0.0（避免畫面 +-0.0%）", () => {
    expect(subscriptionGrowthRate([subPoint(10000), subPoint(9996)])).toBe("0.0");
  });

  it("只看首尾、不受中間波動影響", () => {
    expect(subscriptionGrowthRate([subPoint(100), subPoint(999), subPoint(110)])).toBe("10.0");
  });
});

describe("summarizeBits", () => {
  it("空陣列全為 0", () => {
    expect(summarizeBits([])).toEqual({ totalBits: 0, totalRevenue: 0, totalEvents: 0 });
  });

  it("加總 bits 與事件數，收益以 1 Bit = $0.01 估算", () => {
    expect(summarizeBits([bitsPoint(150, 3), bitsPoint(50, 1)])).toEqual({
      totalBits: 200,
      totalRevenue: 2,
      totalEvents: 4,
    });
  });
});

describe("revenueBreakdown", () => {
  it("兩來源都有收益時兩切片都在、百分比依總額計算", () => {
    const result = revenueBreakdown(overview(75, 25, 100));
    expect(result.slices).toEqual([
      { key: "subscriptions", value: 75 },
      { key: "bits", value: 25 },
    ]);
    expect(result.subPercentage).toBe("75.0");
    expect(result.bitsPercentage).toBe("25.0");
  });

  it("單一來源為 0 時該切片被 filter、另一來源 100%", () => {
    const result = revenueBreakdown(overview(0, 40, 40));
    expect(result.slices).toEqual([{ key: "bits", value: 40 }]);
    expect(result.subPercentage).toBe("0.0");
    expect(result.bitsPercentage).toBe("100.0");
  });

  it("monthToDate 缺欄（舊後端）或 subscriptionRevenue null 時不退回整月費率混算", () => {
    const missing = overview(75, 25, 100);
    delete missing.monthToDate;
    expect(revenueBreakdown(missing)).toEqual({
      slices: [],
      subPercentage: null,
      bitsPercentage: null,
    });
    const nulled = overview(75, 25, 25);
    nulled.monthToDate!.subscriptionRevenue = null;
    expect(revenueBreakdown(nulled)).toEqual({
      slices: [],
      subPercentage: null,
      bitsPercentage: null,
    });
  });

  it("總額為 0 時不除零、切片為空、百分比 0.0", () => {
    const result = revenueBreakdown(overview(0, 0, 0));
    expect(result.slices).toEqual([]);
    expect(result.subPercentage).toBe("0.0");
    expect(result.bitsPercentage).toBe("0.0");
  });
});
