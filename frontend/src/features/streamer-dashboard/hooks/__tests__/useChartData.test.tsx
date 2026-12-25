import { renderHook, waitFor, act } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  useTimeSeriesData,
  useHeatmapData,
  useSubscriptionTrendData,
  useStreamerSummary,
  streamerDashboardKeys,
} from "../useChartData";
import { useState, type ReactNode } from "react";
import * as streamerApi from "@/lib/api/streamer";

jest.mock("@/lib/api/streamer");
const mockedStreamerApi = streamerApi as jest.Mocked<typeof streamerApi>;

// 每個 renderHook 一個全新 QueryClient；retryDelay 0 讓重試測試不等待
function Wrapper({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
const wrapper = Wrapper;

function wrapperWithClient(client: QueryClient) {
  return function WrapperWithClient({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

describe("useChartData Hooks", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe("useTimeSeriesData", () => {
    const mockData = [
      { date: "2025-12-01", totalHours: 4.5, sessionCount: 2 },
      { date: "2025-12-02", totalHours: 3.2, sessionCount: 1 },
    ];

    it("should fetch time series data", async () => {
      mockedStreamerApi.getStreamerTimeSeries.mockResolvedValue({
        data: mockData,
        range: "7d",
        granularity: "day",
        isEstimated: false,
      });

      const { result } = renderHook(() => useTimeSeriesData("7d", "day"), { wrapper });

      // BH：無快取時掛載即抓取（bootstrap 失敗不再永遠空圖）
      await waitFor(() => {
        expect(result.current.data).toEqual(mockData);
      });

      expect(result.current.error).toBeNull();
    });

    it("should handle errors", async () => {
      mockedStreamerApi.getStreamerTimeSeries.mockRejectedValue(new Error("API Error"));

      const { result } = renderHook(() => useTimeSeriesData("30d", "week"), { wrapper });

      await result.current.refresh();

      await waitFor(() => {
        expect(result.current.error).toBe("generic");
      });

      expect(result.current.data).toEqual([]);
    });

    it("should provide refresh function", async () => {
      mockedStreamerApi.getStreamerTimeSeries.mockResolvedValue({
        data: mockData,
        range: "7d",
        granularity: "day",
        isEstimated: false,
      });

      const { result } = renderHook(() => useTimeSeriesData("7d", "day"), { wrapper });

      await result.current.refresh();

      await waitFor(() => expect(result.current.isLoading).toBe(false));

      expect(result.current.refresh).toBeDefined();
      expect(typeof result.current.refresh).toBe("function");
    });

    it("should not fetch time series when disabled", () => {
      const { result } = renderHook(() => useTimeSeriesData("7d", "day", false), { wrapper });

      expect(mockedStreamerApi.getStreamerTimeSeries).not.toHaveBeenCalled();
      expect(result.current.data).toEqual([]);
      expect(result.current.isLoading).toBe(false);
    });
  });

  describe("useHeatmapData", () => {
    const mockData = [
      { dayOfWeek: 0, hour: 10, value: 50 },
      { dayOfWeek: 1, hour: 14, value: 80 },
    ];

    it("should fetch heatmap data", async () => {
      mockedStreamerApi.getStreamerHeatmap.mockResolvedValue({
        data: mockData,
        range: "7d",
        maxValue: 80,
        minValue: 50,
        isEstimated: false,
      });

      const { result } = renderHook(() => useHeatmapData("7d"), { wrapper });

      await result.current.refresh();

      await waitFor(() => {
        expect(result.current.data).toEqual(mockData);
      });

      expect(result.current.error).toBeNull();
    });

    it("should handle heatmap errors", async () => {
      mockedStreamerApi.getStreamerHeatmap.mockRejectedValue(new Error("Heatmap Error"));

      const { result } = renderHook(() => useHeatmapData("30d"), { wrapper });

      await result.current.refresh();

      await waitFor(() => {
        expect(result.current.error).toBe("generic");
      });

      expect(result.current.data).toEqual([]);
    });

    it("should not fetch heatmap when disabled", () => {
      const { result } = renderHook(() => useHeatmapData("30d", false), { wrapper });

      expect(mockedStreamerApi.getStreamerHeatmap).not.toHaveBeenCalled();
      expect(result.current.data).toEqual([]);
      expect(result.current.isLoading).toBe(false);
    });
  });

  describe("useSubscriptionTrendData", () => {
    const mockSubData = [
      { date: "2025-12-01", subsTotal: 100, subsDelta: 5 },
      { date: "2025-12-02", subsTotal: 105, subsDelta: 5 },
    ];

    it("should fetch subscription trend data", async () => {
      mockedStreamerApi.getStreamerSubscriptionTrend.mockResolvedValue({
        range: "30d",
        data: mockSubData,
        hasExactData: true,
        isEstimated: false,
        estimateSource: "daily_snapshot",
        currentDataDays: 30,
        minDataDays: 7,
        availableDays: 30,
      });

      const { result } = renderHook(() => useSubscriptionTrendData("30d"), { wrapper });

      await result.current.refresh();

      await waitFor(() => {
        expect(result.current.data).toEqual(mockSubData);
      });

      expect(result.current.error).toBeNull();
      expect(result.current.hasExactData).toBe(true);
      expect(result.current.isEstimated).toBe(false);
      expect(result.current.currentDataDays).toBe(30);
      expect(result.current.minDataDays).toBe(7);
    });

    it("should return defaults when data is undefined", async () => {
      mockedStreamerApi.getStreamerSubscriptionTrend.mockResolvedValue({
        range: "7d",
        data: [],
        hasExactData: false,
        isEstimated: true,
        estimateSource: "daily_snapshot",
        currentDataDays: 3,
        minDataDays: 7,
        availableDays: 3,
      });

      const { result } = renderHook(() => useSubscriptionTrendData("7d"), { wrapper });

      await result.current.refresh();

      await waitFor(() => {
        expect(result.current.isEstimated).toBe(true);
      });

      expect(result.current.data).toEqual([]);
      expect(result.current.hasExactData).toBe(false);
      expect(result.current.currentDataDays).toBe(3);
    });

    it("should not fetch when disabled", () => {
      const { result } = renderHook(() => useSubscriptionTrendData("7d", false), { wrapper });

      // Disabled — should never call API
      expect(mockedStreamerApi.getStreamerSubscriptionTrend).not.toHaveBeenCalled();
      expect(result.current.data).toEqual([]);
      expect(result.current.isLoading).toBe(false);
    });

    it("should handle subscription trend errors", async () => {
      mockedStreamerApi.getStreamerSubscriptionTrend.mockRejectedValue(
        new Error("Sub Trend Error")
      );

      const { result } = renderHook(() => useSubscriptionTrendData("30d"), { wrapper });

      await result.current.refresh();

      await waitFor(() => {
        expect(result.current.error).toBe("generic");
      });

      expect(result.current.data).toEqual([]);
    });
  });

  describe("useStreamerSummary (UH)", () => {
    const mockSummary = {
      range: "30d" as const,
      totalStreamHours: 10.5,
      totalStreamSessions: 5,
      avgStreamDurationMinutes: 126,
      isEstimated: false,
    };

    it("does not fetch while disabled (bootstrap pending), fetches once when enabled", async () => {
      mockedStreamerApi.getStreamerSummary.mockResolvedValue(mockSummary);
      const { result, rerender } = renderHook(
        ({ enabled }: { enabled: boolean }) => useStreamerSummary("30d", enabled),
        { wrapper, initialProps: { enabled: false } }
      );
      expect(mockedStreamerApi.getStreamerSummary).not.toHaveBeenCalled();
      expect(result.current.isLoading).toBe(false);

      rerender({ enabled: true });
      await waitFor(() => expect(result.current.data).toEqual(mockSummary));
      expect(mockedStreamerApi.getStreamerSummary).toHaveBeenCalledTimes(1);
    });

    it("bootstrap-seeded summary is not refetched on mount", async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
      client.setQueryData(streamerDashboardKeys.summary("30d"), mockSummary);
      const { result } = renderHook(() => useStreamerSummary("30d", true), {
        wrapper: wrapperWithClient(client),
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(result.current.data).toEqual(mockSummary);
      expect(mockedStreamerApi.getStreamerSummary).not.toHaveBeenCalled();
    });
  });

  describe("retry policy (UH)", () => {
    it.each([
      [400, "badRequest"],
      [429, "rateLimited"],
    ])("does not retry %s", async (status, messageKey) => {
      mockedStreamerApi.getStreamerHeatmap.mockRejectedValue(
        Object.assign(new Error(`HTTP ${status}`), { status })
      );
      const { result } = renderHook(() => useHeatmapData("30d"), { wrapper });
      // VV（ERR-4）：error 改在地化鍵（mock t 回鍵名）
      await waitFor(() => expect(result.current.error).toBe(messageKey));
      expect(mockedStreamerApi.getStreamerHeatmap).toHaveBeenCalledTimes(1);
    });

    it("retries 5xx at most once", async () => {
      mockedStreamerApi.getStreamerHeatmap.mockRejectedValue(
        Object.assign(new Error("HTTP 500"), { status: 500 })
      );
      const { result } = renderHook(() => useHeatmapData("30d"), { wrapper });
      await waitFor(() => expect(result.current.error).toBe("serverError"));
      expect(mockedStreamerApi.getStreamerHeatmap).toHaveBeenCalledTimes(2);
    });
  });

  it("背景重抓失敗時保留既有資料且不回報 error（UQ）", async () => {
    const mockData = [{ date: "2025-12-01", totalHours: 4.5, sessionCount: 2 }];
    mockedStreamerApi.getStreamerTimeSeries
      .mockResolvedValueOnce({
        data: mockData,
        range: "7d",
        granularity: "day",
        isEstimated: false,
      })
      .mockRejectedValue(new Error("refetch failed"));
    const { result } = renderHook(() => useTimeSeriesData("7d", "day"), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(mockData));

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.data).toEqual(mockData);
    expect(result.current.error).toBeNull();
  });

  it("離線 paused 時 isLoading 為 true、不誤報無資料（UQ）", async () => {
    mockedStreamerApi.getStreamerHeatmap.mockResolvedValue({
      data: [],
      range: "7d",
      maxValue: 0,
      minValue: 0,
      isEstimated: false,
    });
    onlineManager.setOnline(false);
    try {
      const { result } = renderHook(() => useHeatmapData("7d"), { wrapper });
      expect(result.current.isLoading).toBe(true);
      expect(result.current.error).toBeNull();
      expect(mockedStreamerApi.getStreamerHeatmap).not.toHaveBeenCalled();
      onlineManager.setOnline(true);
      await waitFor(() => expect(result.current.isLoading).toBe(false));
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("switching back to a previous range hits the cache (UH)", async () => {
    mockedStreamerApi.getStreamerTimeSeries.mockImplementation(async (range) => ({
      data: [{ date: "2025-12-01", totalHours: range === "7d" ? 7 : 30, sessionCount: 1 }],
      range: range ?? "30d",
      granularity: "day" as const,
      isEstimated: false,
    }));
    const { result, rerender } = renderHook(
      ({ range }: { range: "7d" | "30d" }) => useTimeSeriesData(range, "day"),
      { wrapper, initialProps: { range: "7d" as "7d" | "30d" } }
    );
    await waitFor(() => expect(result.current.data[0]?.totalHours).toBe(7));
    rerender({ range: "30d" });
    await waitFor(() => expect(result.current.data[0]?.totalHours).toBe(30));
    rerender({ range: "7d" });
    await waitFor(() => expect(result.current.data[0]?.totalHours).toBe(7));
    // 7d 只抓一次（切回命中 staleTime 內快取），30d 一次
    expect(mockedStreamerApi.getStreamerTimeSeries).toHaveBeenCalledTimes(2);
  });
});
