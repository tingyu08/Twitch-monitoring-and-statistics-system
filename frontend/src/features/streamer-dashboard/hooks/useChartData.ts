/**
 * Streamer Dashboard Data Hooks using React Query
 *
 * 第 6 輪審查 UH：實況主儀表板由 SWR 遷移至 React Query，與 viewer
 * 資料層統一。bootstrap 以 setQueryData 預填（寫入 dataUpdatedAt），
 * staleTime 30 秒內掛載不重抓，取代舊 SWR 的 bootstrapSeededAt 補丁。
 */

import { useQuery } from "@tanstack/react-query";
import {
  getStreamerSummary,
  getStreamerTimeSeries,
  getStreamerHeatmap,
  getStreamerSubscriptionTrend,
} from "@/lib/api/streamer";
import type {
  StreamerSummary,
  TimeSeriesDataPoint,
  HeatmapResponse,
  SubscriptionTrendResponse,
} from "@/lib/api/streamer";
import { chartLogger } from "@/lib/logger";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";

export type ChartRange = "7d" | "30d" | "90d";
export type ChartGranularity = "day" | "week";

/** 儀表板 query key；page bootstrap 預填與各 hook 共用同一組。 */
export const streamerDashboardKeys = {
  summary: (range: ChartRange) => ["streamer", "summary", range] as const,
  timeSeries: (range: ChartRange, granularity: ChartGranularity) =>
    ["streamer", "time-series", range, granularity] as const,
  heatmap: (range: ChartRange) => ["streamer", "heatmap", range] as const,
  subscriptionTrend: (range: ChartRange) => ["streamer", "subscription-trend", range] as const,
};

// 第 6 輪審查 UH：4xx（含 429）不重試——429 依 Retry-After 等待會
// 長時間卡住圖表，且舊 SWR 三次退避對重查詢過重；其他錯誤最多重試一次
// （failureCount 從 0 起算）。
export function shouldRetryDashboardQuery(failureCount: number, error: unknown): boolean {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  if (typeof status === "number" && status >= 400 && status < 500) return false;
  // ADS（#80）：守衛擋下的 INVALID_RESPONSE status 是 200，重抓同一份
  // 壞形狀不會變好，不重試、直接呈現錯誤。
  if (code === "INVALID_RESPONSE") return false;
  return failureCount < 1;
}

// 全域 queryClient refetchOnMount:false；圖表覆寫 true，讓非 bootstrap
// 預填的區間/粒度在 stale（30 秒）後掛載重驗證（HR 行為），預填鍵
// 因 setQueryData 寫入新鮮時間戳而跳過（HX 行為）。
const dashboardQueryOptions = {
  staleTime: 30_000,
  refetchOnMount: true,
  refetchOnWindowFocus: false,
  refetchOnReconnect: true,
  retry: shouldRetryDashboardQuery,
} as const;

/**
 * 開台統計總覽。enabled=false（bootstrap 未結束）時不抓，避免與
 * bootstrap BFF 重複請求同一份 30d summary。
 */
export function useStreamerSummary(range: ChartRange, enabled = true) {
  return useQuery<StreamerSummary>({
    queryKey: streamerDashboardKeys.summary(range),
    queryFn: () => getStreamerSummary(range),
    enabled,
    ...dashboardQueryOptions,
  });
}

// 第 6 輪審查 UQ：背景重抓失敗時 React Query 保留舊 data 並設定 error，
// 有快取資料就不回報 error，避免已載入圖表被錯誤畫面蓋掉且無從恢復；
// isLoading 改用 enabled && isPending，離線 paused（isLoading=false）
// 時顯示載入中而非誤報無資料，停用（bootstrap 未結束）仍為 false。
export function useTimeSeriesData(
  range: ChartRange,
  granularity: ChartGranularity,
  enabled = true
) {
  const apiErrorMessage = useApiErrorMessage();
  const { data, error, isPending, refetch } = useQuery<TimeSeriesDataPoint[]>({
    queryKey: streamerDashboardKeys.timeSeries(range, granularity),
    queryFn: async () => {
      chartLogger.debug("Fetching time series data", { range, granularity });
      const response = await getStreamerTimeSeries(range, granularity);
      return response.data;
    },
    enabled,
    ...dashboardQueryOptions,
  });

  return {
    data: Array.isArray(data) ? data : [],
    // VV（ERR-4）：error 字串直接顯示給使用者，改經 code/status 在地化
    error: data === undefined && error ? apiErrorMessage(error) : null,
    isLoading: enabled && isPending,
    refresh: refetch,
  };
}

export function useHeatmapData(range: ChartRange, enabled = true) {
  const apiErrorMessage = useApiErrorMessage();
  const { data, error, isPending, refetch } = useQuery<HeatmapResponse>({
    queryKey: streamerDashboardKeys.heatmap(range),
    queryFn: async () => {
      chartLogger.debug("Fetching heatmap data", { range });
      return getStreamerHeatmap(range);
    },
    enabled,
    ...dashboardQueryOptions,
  });

  return {
    data: data?.data || [],
    // VV（ERR-4）：error 字串直接顯示給使用者，改經 code/status 在地化
    error: data === undefined && error ? apiErrorMessage(error) : null,
    isLoading: enabled && isPending,
    refresh: refetch,
  };
}

export function useSubscriptionTrendData(range: ChartRange, enabled = true) {
  const apiErrorMessage = useApiErrorMessage();
  const { data, error, isPending, refetch } = useQuery<SubscriptionTrendResponse>({
    queryKey: streamerDashboardKeys.subscriptionTrend(range),
    queryFn: async () => {
      chartLogger.debug("Fetching subscription trend data", { range });
      return getStreamerSubscriptionTrend(range);
    },
    enabled,
    ...dashboardQueryOptions,
  });

  return {
    data: data?.data || [],
    hasExactData: data?.hasExactData ?? false,
    isEstimated: data?.isEstimated ?? false,
    currentDataDays: data?.currentDataDays ?? 0,
    minDataDays: data?.minDataDays ?? 7,
    // VV（ERR-4）：error 字串直接顯示給使用者，改經 code/status 在地化
    error: data === undefined && error ? apiErrorMessage(error) : null,
    isLoading: enabled && isPending,
    refresh: refetch,
  };
}
