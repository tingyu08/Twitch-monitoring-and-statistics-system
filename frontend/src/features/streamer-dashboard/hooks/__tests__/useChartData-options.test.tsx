/**
 * 第 6 輪審查 HT：HR 回歸測試——圖表 hook 不可設 revalidateIfStale:false，
 * 否則非 30d 區間在 SPA 工作階段內永遠不重驗證。
 */
import { renderHook } from "@testing-library/react";
import useSWR from "swr";
import { useTimeSeriesData, useHeatmapData, useSubscriptionTrendData } from "../useChartData";

jest.mock("swr", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    data: undefined,
    error: undefined,
    isLoading: false,
    mutate: jest.fn(),
  })),
}));
jest.mock("@/lib/api/streamer", () => ({
  getStreamerTimeSeries: jest.fn(),
  getStreamerHeatmap: jest.fn(),
  getStreamerSubscriptionTrend: jest.fn(),
}));

const mockUseSWR = useSWR as jest.Mock;

describe("useChartData SWR options (HR)", () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ["useTimeSeriesData", () => useTimeSeriesData("7d", "day")],
    ["useHeatmapData", () => useHeatmapData("90d")],
    ["useSubscriptionTrendData", () => useSubscriptionTrendData("7d")],
  ])("%s does not disable stale revalidation", (_name, hook) => {
    renderHook(hook as () => unknown);
    const options = mockUseSWR.mock.calls[0][2];
    expect(options.revalidateIfStale).toBe(true);
    expect(options.dedupingInterval).toBe(30000);
  });
});

describe("bootstrap seeded keys skip mount revalidation (HX)", () => {
  it("seeded key gets revalidateIfStale=false, unseeded stays true", () => {
    const { markBootstrapSeeded } = jest.requireActual(
      "../useChartData"
    ) as typeof import("../useChartData");
    markBootstrapSeeded(["/api/streamer/heatmap/30d"]);
    renderHook(() => useHeatmapData("30d"));
    expect(mockUseSWR.mock.calls.at(-1)[2].revalidateIfStale).toBe(false);
    renderHook(() => useHeatmapData("7d"));
    expect(mockUseSWR.mock.calls.at(-1)[2].revalidateIfStale).toBe(true);
  });
});

describe("chartOnErrorRetry (HZ/ID)", () => {
  const getOnErrorRetry = () => {
    renderHook(() => useHeatmapData("30d"));
    return mockUseSWR.mock.calls.at(-1)[2].onErrorRetry as (
      error: unknown,
      key: string,
      config: unknown,
      revalidate: jest.Mock,
      opts: { retryCount: number; dedupe?: boolean }
    ) => void;
  };

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([400, 401, 403, 404])("does not retry %s", (status) => {
    const revalidate = jest.fn();
    getOnErrorRetry()({ status }, "k", {}, revalidate, { retryCount: 1, dedupe: true });
    jest.runAllTimers();
    expect(revalidate).not.toHaveBeenCalled();
  });

  it("429 waits retryAfterMs and preserves dedupe", () => {
    const revalidate = jest.fn();
    getOnErrorRetry()({ status: 429, retryAfterMs: 45_000 }, "k", {}, revalidate, {
      retryCount: 1,
      dedupe: true,
    });
    jest.advanceTimersByTime(44_999);
    expect(revalidate).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(revalidate).toHaveBeenCalledWith({ retryCount: 1, dedupe: true });
  });

  it("429 without retryAfterMs waits 60s", () => {
    const revalidate = jest.fn();
    getOnErrorRetry()({ status: 429 }, "k", {}, revalidate, { retryCount: 1 });
    jest.advanceTimersByTime(59_999);
    expect(revalidate).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(revalidate).toHaveBeenCalled();
  });

  it("retries 5xx up to retryCount 3 then stops", () => {
    const onErrorRetry = getOnErrorRetry();
    const revalidate = jest.fn();
    onErrorRetry({ status: 500 }, "k", {}, revalidate, { retryCount: 3, dedupe: true });
    jest.runAllTimers();
    expect(revalidate).toHaveBeenCalledTimes(1);
    onErrorRetry({ status: 500 }, "k", {}, revalidate, { retryCount: 4, dedupe: true });
    jest.runAllTimers();
    expect(revalidate).toHaveBeenCalledTimes(1);
  });
});
