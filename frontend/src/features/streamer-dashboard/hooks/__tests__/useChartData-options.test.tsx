/**
 * 第 6 輪審查 UH：SWR→React Query 後的選項回歸測試——
 * 圖表 query 必須覆寫全域 refetchOnMount:false（HR：stale 後掛載重驗證；
 * bootstrap 預填鍵靠 setQueryData 的新鮮時間戳 + staleTime 跳過，HX），
 * retry 為 4xx（含 429）不重試、其他最多一次（取代 HZ 的 SWR 三次退避）。
 */
import { renderHook } from "@testing-library/react";
import { useQuery } from "@tanstack/react-query";
import {
  useTimeSeriesData,
  useHeatmapData,
  useSubscriptionTrendData,
  useStreamerSummary,
  shouldRetryDashboardQuery,
} from "../useChartData";

jest.mock("@tanstack/react-query", () => ({
  useQuery: jest.fn(() => ({
    data: undefined,
    error: null,
    isLoading: false,
    refetch: jest.fn(),
  })),
}));
jest.mock("@/lib/api/streamer", () => ({
  getStreamerSummary: jest.fn(),
  getStreamerTimeSeries: jest.fn(),
  getStreamerHeatmap: jest.fn(),
  getStreamerSubscriptionTrend: jest.fn(),
}));

const mockUseQuery = useQuery as jest.Mock;

describe("useChartData React Query options (UH)", () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ["useStreamerSummary", () => useStreamerSummary("30d"), ["streamer", "summary", "30d"]],
    [
      "useTimeSeriesData",
      () => useTimeSeriesData("7d", "day"),
      ["streamer", "time-series", "7d", "day"],
    ],
    ["useHeatmapData", () => useHeatmapData("90d"), ["streamer", "heatmap", "90d"]],
    [
      "useSubscriptionTrendData",
      () => useSubscriptionTrendData("7d"),
      ["streamer", "subscription-trend", "7d"],
    ],
  ])("%s revalidates on mount when stale and uses dashboard retry", (_name, hook, queryKey) => {
    renderHook(hook as () => unknown);
    const options = mockUseQuery.mock.calls[0][0];
    expect(options.queryKey).toEqual(queryKey);
    expect(options.refetchOnMount).toBe(true);
    expect(options.staleTime).toBe(30_000);
    expect(options.refetchOnWindowFocus).toBe(false);
    expect(options.refetchOnReconnect).toBe(true);
    expect(options.retry).toBe(shouldRetryDashboardQuery);
  });

  it("passes enabled through so bootstrap-pending queries do not fetch", () => {
    renderHook(() => useStreamerSummary("30d", false));
    expect(mockUseQuery.mock.calls[0][0].enabled).toBe(false);
    renderHook(() => useHeatmapData("30d", false));
    expect(mockUseQuery.mock.calls[1][0].enabled).toBe(false);
  });
});

describe("shouldRetryDashboardQuery (UH)", () => {
  it.each([400, 401, 403, 404, 429])("does not retry %s", (status) => {
    expect(shouldRetryDashboardQuery(0, { status })).toBe(false);
  });

  it("retries 5xx / network errors at most once", () => {
    expect(shouldRetryDashboardQuery(0, { status: 500 })).toBe(true);
    expect(shouldRetryDashboardQuery(1, { status: 500 })).toBe(false);
    expect(shouldRetryDashboardQuery(0, new Error("network"))).toBe(true);
    expect(shouldRetryDashboardQuery(1, new Error("network"))).toBe(false);
    expect(shouldRetryDashboardQuery(0, null)).toBe(true);
    // ADS（#80）：守衛擋下的 INVALID_RESPONSE 不重試
    expect(shouldRetryDashboardQuery(0, { status: 200, code: "INVALID_RESPONSE" })).toBe(false);
  });
});
