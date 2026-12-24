/**
 * Chart Data Hooks using SWR
 *
 * 使用 SWR 管理圖表資料獲取、快取和重新驗證
 */

import useSWR from "swr";
import {
  getStreamerTimeSeries,
  getStreamerHeatmap,
  getStreamerSubscriptionTrend,
} from "@/lib/api/streamer";
import type {
  TimeSeriesDataPoint,
  HeatmapCell,
  HeatmapResponse,
  SubscriptionTrendResponse,
  SubscriptionDataPoint,
} from "@/lib/api/streamer";
import { chartLogger } from "@/lib/logger";

export type ChartRange = "7d" | "30d" | "90d";

// 第 6 輪審查 HX：bootstrap 以 mutate(key, data, false) 預填不會寫入
// SWR 的 FETCH 時間戳，dedupingInterval 擋不到掛載重驗證，預填等於
// 失效。記錄預填時間，30 秒內的鍵跳過掛載重驗證；其他區間/粒度
// 維持 HR 行為（掛載重驗證）。
const bootstrapSeededAt = new Map<string, number>();

export function markBootstrapSeeded(keys: string[]): void {
  const now = Date.now();
  for (const key of keys) bootstrapSeededAt.set(key, now);
}

// 第 6 輪審查 HZ：SWR 預設錯誤重試不限次數、不看狀態碼。
// 永久性 4xx 不重試；429 依 Retry-After 延後；其他最多 3 次。
type ChartErrorRetryOpts = { retryCount: number; dedupe?: boolean };
type ChartErrorRetry = (
  error: unknown,
  key: string,
  config: unknown,
  revalidate: (opts: ChartErrorRetryOpts) => void,
  opts: ChartErrorRetryOpts
) => void;

// SWR 呼叫時 retryCount 從 1 起算（ID）
const chartOnErrorRetry: ChartErrorRetry = (error, _key, _config, revalidate, opts) => {
  const { retryCount } = opts;
  const { status, retryAfterMs } = (error ?? {}) as {
    status?: unknown;
    retryAfterMs?: unknown;
  };
  if (status === 400 || status === 401 || status === 403 || status === 404) return;
  if (retryCount > 3) return;
  const delay =
    status === 429
      ? typeof retryAfterMs === "number" && retryAfterMs > 0
        ? retryAfterMs
        : 60_000
      : Math.min(5_000 * 2 ** (retryCount - 1), 30_000);
  setTimeout(() => revalidate({ ...opts }), delay);
};

function shouldRevalidateIfStale(key: string | null): boolean {
  if (!key) return true;
  const seededAt = bootstrapSeededAt.get(key);
  return !(seededAt !== undefined && Date.now() - seededAt < 30_000);
}
export type ChartGranularity = "day" | "week";

/**
 * 使用 SWR 獲取時間序列資料
 */
export function useTimeSeriesData(
  range: ChartRange,
  granularity: ChartGranularity,
  enabled = true
) {
  const key = enabled ? `/api/streamer/time-series/${range}/${granularity}` : null;
  const { data, error, isLoading, mutate } = useSWR<TimeSeriesDataPoint[]>(
    key,
    async () => {
      chartLogger.debug("Fetching time series data", { range, granularity });
      const response = await getStreamerTimeSeries(range, granularity);
      return response.data;
    },
    {
      revalidateOnFocus: false,
      // HR：非 bootstrap 預填的區間/粒度掛載重驗證；HX：預填鍵
      // 30 秒內跳過，避免 bootstrap 後重打三支重查詢。
      revalidateIfStale: shouldRevalidateIfStale(key),
      revalidateOnReconnect: true,
      dedupingInterval: 30000, // 30秒內不重複請求
      onErrorRetry: chartOnErrorRetry,
    }
  );

  return {
    data: Array.isArray(data) ? data : [],
    error: error?.message || null,
    isLoading,
    refresh: mutate,
  };
}

/**
 * 使用 SWR 獲取熱力圖資料
 */
export function useHeatmapData(range: ChartRange, enabled = true) {
  const key = enabled ? `/api/streamer/heatmap/${range}` : null;
  const { data, error, isLoading, mutate } = useSWR<HeatmapResponse>(
    key,
    async () => {
      chartLogger.debug("Fetching heatmap data", { range });
      const response = await getStreamerHeatmap(range);
      return response;
    },
    {
      revalidateOnFocus: false,
      // HR：非 bootstrap 預填的區間/粒度掛載重驗證；HX：預填鍵
      // 30 秒內跳過，避免 bootstrap 後重打三支重查詢。
      revalidateIfStale: shouldRevalidateIfStale(key),
      revalidateOnReconnect: true,
      dedupingInterval: 30000,
      onErrorRetry: chartOnErrorRetry,
    }
  );

  return {
    data: data?.data || [],
    maxValue: data?.maxValue || 0,
    minValue: data?.minValue || 0,
    error: error?.message || null,
    isLoading,
    refresh: mutate,
  };
}

/**
 * 使用 SWR 獲取訂閱趨勢資料
 */
export function useSubscriptionTrendData(range: ChartRange, enabled = true) {
  const key = enabled ? `/api/streamer/subscription-trend/${range}` : null;
  const { data, error, isLoading, mutate } = useSWR<SubscriptionTrendResponse>(
    key,
    async () => {
      chartLogger.debug("Fetching subscription trend data", { range });
      const response = await getStreamerSubscriptionTrend(range);
      return response;
    },
    {
      revalidateOnFocus: false,
      // HR：非 bootstrap 預填的區間/粒度掛載重驗證；HX：預填鍵
      // 30 秒內跳過，避免 bootstrap 後重打三支重查詢。
      revalidateIfStale: shouldRevalidateIfStale(key),
      revalidateOnReconnect: true,
      dedupingInterval: 30000,
      onErrorRetry: chartOnErrorRetry,
    }
  );

  return {
    data: data?.data || [],
    hasExactData: data?.hasExactData ?? false,
    isEstimated: data?.isEstimated ?? false,
    currentDataDays: data?.currentDataDays ?? 0,
    minDataDays: data?.minDataDays ?? 7,
    error: error?.message || null,
    isLoading,
    refresh: mutate,
  };
}
