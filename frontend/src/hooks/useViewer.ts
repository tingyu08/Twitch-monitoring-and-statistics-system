/**
 * React Query Hooks for Viewer API
 * P1 優化：統一管理 Viewer 相關的資料請求，自動處理快取和去重
 */

import { keepPreviousData, useQuery, UseQueryResult, useQueryClient } from "@tanstack/react-query";
import { HttpClientError } from "@/lib/api/httpClient";
import { viewerApi } from "@/lib/api/viewer";
import type {
  FollowedChannel,
  ViewerChannelStats,
  ViewerMessageStatsResponse,
  GameStats,
  ViewerTrendPoint,
} from "@/lib/api/viewer";

export function mergeFollowedChannels(
  fresh: FollowedChannel[],
  prev?: FollowedChannel[]
): FollowedChannel[] {
  if (!prev || prev.length === 0) return fresh;
  const prevMap = new Map(prev.map((ch) => [ch.id, ch]));

  return fresh.map((channel) => {
    const previous = prevMap.get(channel.id);
    if (!previous) return channel;

    const prevViewer = previous.viewerCount ?? previous.currentViewerCount ?? 0;
    const freshViewer = channel.viewerCount ?? channel.currentViewerCount ?? 0;
    const mergedViewer =
      channel.isLive && previous.isLive ? Math.max(freshViewer, prevViewer) : freshViewer;

    const mergedMessageCount = Math.max(channel.messageCount ?? 0, previous.messageCount ?? 0);
    const mergedWatchMinutes = Math.max(
      channel.totalWatchMinutes ?? 0,
      previous.totalWatchMinutes ?? 0
    );

    return {
      ...channel,
      totalWatchMinutes: mergedWatchMinutes,
      viewerCount: mergedViewer || channel.viewerCount,
      currentViewerCount: mergedViewer || channel.currentViewerCount,
      currentTitle: channel.currentTitle || previous.currentTitle,
      currentGameName: channel.currentGameName || previous.currentGameName,
      currentStreamStartedAt: channel.currentStreamStartedAt || previous.currentStreamStartedAt,
      messageCount: mergedMessageCount,
    };
  });
}

const CHANNELS_QUERY_KEY = ["viewer", "channels"] as const;
export const CHANNELS_POLL_INTERVAL_MS = 20 * 1000;
/** 第 6 輪審查 CH N1：429 沒帶（或讀不到）Retry-After 時的退避時間 */
export const CHANNELS_DEFAULT_RATE_LIMIT_BACKOFF_MS = 60 * 1000;
const MIN_BACKOFF_TICK_MS = 1000;

/**
 * 第 6 輪審查 CH N1：429 退避截止時間（epoch ms）；非 429 回 null。
 * 由 query state 推算（errorUpdatedAt + Retry-After），不另存狀態，多個 observer 一致。
 */
function getRateLimitedUntil(error: unknown, errorUpdatedAt: number): number | null {
  if (!(error instanceof HttpClientError) || error.status !== 429) {
    return null;
  }
  return errorUpdatedAt + (error.retryAfterMs ?? CHANNELS_DEFAULT_RATE_LIMIT_BACKOFF_MS);
}

/**
 * 取得追蹤的頻道列表
 * P1 Optimization: 使用 refetchInterval 自動更新觀眾數
 * 取代原本的 WebSocket channel.update 和 stats-update 事件
 *
 * 第 6 輪審查 CH N1：遇 429 暫停輪詢，依 Retry-After 退避後再恢復 20 秒輪詢；
 * 退避期間頁面的可見性 / socket 重連手動 refetch 也不打網路（直接沿用 429 錯誤），
 * 429 也不走 React Query 重試，避免在限流中繼續加量。
 */
export function useChannels() {
  const queryClient = useQueryClient();

  return useQuery<FollowedChannel[], Error>({
    queryKey: CHANNELS_QUERY_KEY,
    queryFn: () => {
      const state = queryClient.getQueryState(CHANNELS_QUERY_KEY);
      const until = state ? getRateLimitedUntil(state.error, state.errorUpdatedAt) : null;
      const remaining = until === null ? 0 : until - Date.now();
      if (remaining > 0 && state?.error instanceof HttpClientError) {
        // 新錯誤的 errorUpdatedAt 是現在，帶剩餘毫秒數才能維持原截止時間不被延長
        throw new HttpClientError(state.error.message, 429, remaining);
      }
      return viewerApi.getFollowedChannels();
    },
    staleTime: 15 * 1000, // 15 秒內視為新鮮
    gcTime: 5 * 60 * 1000, // 5 分鐘後清除快取
    refetchInterval: (query) => {
      const until = getRateLimitedUntil(query.state.error, query.state.errorUpdatedAt);
      if (until === null) {
        return CHANNELS_POLL_INTERVAL_MS;
      }
      return Math.max(until - Date.now(), MIN_BACKOFF_TICK_MS);
    },
    // 與全域預設 retry: 1 相同，但 429 不重試
    retry: (failureCount, error) =>
      !(error instanceof HttpClientError && error.status === 429) && failureCount < 1,
    refetchIntervalInBackground: false, // 背景時不輪詢，節省資源
    refetchOnWindowFocus: false, // 避免與可見性手動刷新重複
    select: (data) =>
      mergeFollowedChannels(
        data,
        queryClient.getQueryData(CHANNELS_QUERY_KEY) as FollowedChannel[] | undefined
      ),
  });
}

/**
 * 取得頻道詳細資料（BFF 聚合端點）
 * 一次取得：channelStats + messageStats + gameStats + viewerTrends
 */
export function useChannelDetail(
  channelId: string,
  days = 30,
  customRange?: { startDate: Date; endDate: Date } | null
) {
  return useQuery<
    {
      channelStats: ViewerChannelStats | null;
      messageStats: ViewerMessageStatsResponse | null;
      gameStats: GameStats[] | null;
      viewerTrends: ViewerTrendPoint[] | null;
    } | null,
    Error
  >({
    queryKey: [
      "viewer",
      "channel-detail",
      channelId,
      days,
      customRange?.startDate.getTime() ?? null,
      customRange?.endDate.getTime() ?? null,
    ],
    queryFn: () => viewerApi.getChannelDetailAll(channelId, days, customRange),
    staleTime: 60 * 1000, // 1 分鐘內視為新鮮（詳細頁資料變化較慢）
    gcTime: 10 * 60 * 1000, // 10 分鐘後清除快取
    enabled: !!channelId, // 只有在有 channelId 時才執行查詢
    // 第 6 輪審查 BL：切換時間範圍時保留上一個範圍的資料（isPlaceholderData=true），
    // 頁面不再整頁 spinner 重掛。只在同一頻道內保留，換頻道不能顯示別台的資料。
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[2] === channelId ? keepPreviousData(previousData) : undefined,
  });
}

/**
 * 取得單一頻道統計（用於需要單獨載入的場景）
 */
export function useChannelStats(channelId: string, days = 30) {
  return useQuery<ViewerChannelStats | null, Error>({
    queryKey: ["viewer", "channel-stats", channelId, days],
    queryFn: () => viewerApi.getChannelStats(channelId, days),
    staleTime: 30 * 1000,
    gcTime: 5 * 60 * 1000,
    enabled: !!channelId,
  });
}
