/**
 * React Query Hooks for Viewer API
 * 優化：統一管理 Viewer 相關的資料請求，自動處理快取和去重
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

interface ChannelMergeInput {
  channel: FollowedChannel;
  previous: FollowedChannel;
  fetchStartedAt: number | undefined;
}

function streamStartKey(channel: FollowedChannel): string | null | undefined {
  return channel.streamStartedAt ?? channel.currentStreamStartedAt;
}

function withSocketFallbackFields({ channel, previous }: ChannelMergeInput): FollowedChannel {
  return channel.currentTitle && channel.currentGameName && channel.currentStreamStartedAt
    ? { ...channel }
    : {
        ...channel,
        currentTitle: channel.currentTitle || previous.currentTitle,
        currentGameName: channel.currentGameName || previous.currentGameName,
        currentStreamStartedAt: channel.currentStreamStartedAt || previous.currentStreamStartedAt,
      };
}

function applyFreshPushViewerCount(
  merged: FollowedChannel,
  { channel, previous }: ChannelMergeInput
): void {
  // 後端清單快取 TTL 180 秒，輪詢值可能比 socket 推播舊；
  // 同場直播且推播未滿 180 秒時保留推播觀眾數，避免每分鐘跳回舊值。
  // 場次 key 用 channel 算、不用 fallback 後的 merged，否則 fresh 缺
  // currentStreamStartedAt 時會誤判同場（特徵測試鎖住）。
  const pushFresh =
    previous.viewerCountAt !== undefined && Date.now() - previous.viewerCountAt < 180_000;
  const sameStream =
    channel.isLive && previous.isLive && streamStartKey(channel) === streamStartKey(previous);
  if (pushFresh && sameStream) {
    merged.viewerCount = previous.viewerCount;
    merged.currentViewerCount = previous.currentViewerCount;
    merged.viewerCountAt = previous.viewerCountAt;
  }
}

function applyNewerLiveState(
  merged: FollowedChannel,
  { channel, previous, fetchStartedAt }: ChannelMergeInput
): void {
  // 請求開始後才到的開台/關台推播比這份回應新，保留推播的直播狀態，
  // 避免慢輪詢把 LIVE 標示蓋回舊狀態。
  const pushNewerThanFetch =
    fetchStartedAt !== undefined &&
    previous.liveStatusAt !== undefined &&
    previous.liveStatusAt > fetchStartedAt;
  const liveStateDiffers =
    channel.isLive !== previous.isLive || streamStartKey(channel) !== streamStartKey(previous);
  if (pushNewerThanFetch && liveStateDiffers) {
    merged.isLive = previous.isLive;
    merged.streamStartedAt = previous.streamStartedAt;
    merged.currentStreamStartedAt = previous.currentStreamStartedAt;
    merged.viewerCount = previous.viewerCount;
    merged.currentViewerCount = previous.currentViewerCount;
    merged.viewerCountAt = previous.viewerCountAt;
    merged.currentTitle = previous.currentTitle ?? merged.currentTitle;
    merged.currentGameName = previous.currentGameName ?? merged.currentGameName;
  }
}

/**
 * 推播換分類後的保留時間。後端在寫 DB 前就推 channel.update，整輪
 * 結束才清直播快照，這段期間（與推播前就送出）的輪詢仍帶舊分類，
 * 直接採用會讓卡片翻回舊分類、再等一次輪詢。直播狀態 job 每分鐘
 * 一輪，保留一輪即可；再久會壓住沒收到推播的新分類。
 */
const CATEGORY_PUSH_HOLD_MS = 60 * 1000;

function applyFreshPushCategory(merged: FollowedChannel, { previous }: ChannelMergeInput): void {
  const pushFresh =
    previous.categoryAt !== undefined && Date.now() - previous.categoryAt < CATEGORY_PUSH_HOLD_MS;
  // 用合併後的場次比對：保留了推播直播狀態時分類一併保留，換場或
  // 已下播則以回應為準
  const sameStream =
    merged.isLive && previous.isLive && streamStartKey(merged) === streamStartKey(previous);
  if (pushFresh && sameStream) {
    merged.category = previous.category;
    merged.categoryAt = previous.categoryAt;
  }
}

function applyNewerMessageCount(
  merged: FollowedChannel,
  { channel, previous, fetchStartedAt }: ChannelMergeInput
): void {
  // 請求開始後才套用的 socket 留言增量比這份回應新（回應快照可能
  // 在後端 commit 前讀取），保留增量後的值，避免留言數倒退。請求在
  // 增量之後開始則 fresh 為準，隱私清除歸零仍生效。
  if (
    fetchStartedAt !== undefined &&
    previous.messageCountAt !== undefined &&
    previous.messageCountAt > fetchStartedAt &&
    previous.messageCount > channel.messageCount
  ) {
    merged.messageCount = previous.messageCount;
    merged.messageCountAt = previous.messageCountAt;
  }
}

/**
 * 數值欄位一律以 server fresh 為準。舊版取 Math.max
 * 會讓觀眾數整場只升不降、隱私清除歸零的 messageCount 被舊值蓋回。
 * 只保留 fresh 缺漏時以舊快取補 currentTitle/currentGameName/
 * currentStreamStartedAt（socket 即時欄位）。
 */
export function mergeFollowedChannels(
  fresh: FollowedChannel[],
  prev?: FollowedChannel[],
  fetchStartedAt?: number
): FollowedChannel[] {
  if (!prev || prev.length === 0) return fresh;
  const prevMap = new Map(prev.map((ch) => [ch.id, ch]));

  return fresh.map((channel) => {
    const previous = prevMap.get(channel.id);
    if (!previous) return channel;
    const input: ChannelMergeInput = { channel, previous, fetchStartedAt };
    const merged = withSocketFallbackFields(input);
    applyFreshPushViewerCount(merged, input);
    if (previous.liveStatusAt !== undefined) {
      merged.liveStatusAt = previous.liveStatusAt;
    }
    applyNewerLiveState(merged, input);
    applyFreshPushCategory(merged, input); // 依合併後的直播狀態判斷，須在上一行之後
    applyNewerMessageCount(merged, input);
    return merged;
  });
}

/**
 * 把 live-only 回應合併回整份清單：回應內的頻道以 fresh 為準，
 * 不在回應內的視為離線（清直播欄位，保留觀看時數/留言數等
 * 統計欄位到下次整份抓取）。之後仍交給 mergeFollowedChannels，
 * 請求開始後到的 socket 推播不被舊回應蓋掉。回應含本地沒有的
 * id（新追蹤/新頻道）回 null，呼叫端改抓整份。
 */
export function mergeLiveChannels(
  live: FollowedChannel[],
  prev: FollowedChannel[]
): FollowedChannel[] | null {
  const prevIds = new Set(prev.map((ch) => ch.id));
  if (live.some((ch) => !prevIds.has(ch.id))) return null;
  const liveMap = new Map(live.map((ch) => [ch.id, ch]));
  return prev.map((ch) => {
    const fresh = liveMap.get(ch.id);
    if (fresh) return fresh;
    return {
      ...ch,
      isLive: false,
      viewerCount: 0,
      currentViewerCount: undefined,
      streamStartedAt: null,
      currentStreamStartedAt: undefined,
      currentTitle: undefined,
      currentGameName: undefined,
    };
  });
}

const CHANNELS_QUERY_KEY = ["viewer", "channels"] as const;
/** 整份清單抓取間隔：其間輪詢只抓直播中頻道（live=true） */
export const CHANNELS_FULL_FETCH_INTERVAL_MS = 5 * 60 * 1000;
export const CHANNELS_POLL_INTERVAL_MS = 20 * 1000;
/**
 * socket 連線時開台/關台/觀眾數/留言增量已有推播，
 * 輪詢放寬到 60 秒（多半只抓直播中頻道，整份清單約每 5 分鐘一次；
 * 統計欄位的後端快取 180 秒，20 秒重抓多半拿同一份）；
 * 不再更長：socket 每連線只有 50 個頻道房間，房間外頻道的直播狀態
 * 與觀眾數只能靠輪詢（留言增量仍推到觀眾本人房間），
 * totalWatchMinutes 沒有推播，也只靠輪詢更新（離線頻道等整份抓取）。
 * 斷線維持 20 秒。
 */
export const CHANNELS_CONNECTED_POLL_INTERVAL_MS = 60 * 1000;
/** 429 沒帶（或讀不到）Retry-After 時的退避時間 */
export const CHANNELS_DEFAULT_RATE_LIMIT_BACKOFF_MS = 60 * 1000;
const MIN_BACKOFF_TICK_MS = 1000;

/**
 * 429 退避截止時間（epoch ms）；非 429 回 null。
 * 截止時間存模組變數（見下），由 error 的 errorUpdatedAt + Retry-After 推算更新；
 * socket setQueryData 清掉 error 也不取消退避。
 */
// 429 截止時間存模組變數，socket setQueryData 清掉 error 也不取消退避
let channelsRateLimitedUntil = 0;
// 上次實際打網路抓清單的時間。React Query 每次 query 更新（含 socket
// setQueryData）都會重設 refetchInterval 計時器，推播間隔小於 20 秒時輪詢
// 會被無限延後；interval 改以此時間為錨計算剩餘毫秒。
let lastChannelsFetchStartedAt = 0;
// 上次整份清單抓取時間；0 表示尚無整份基準，下次必抓整份
let lastFullChannelsFetchAt = 0;
export function resetChannelsRateLimitForTests(): void {
  channelsRateLimitedUntil = 0;
  lastChannelsFetchStartedAt = 0;
  lastFullChannelsFetchAt = 0;
}
function getRateLimitedUntil(error: unknown, errorUpdatedAt: number): number | null {
  if (error instanceof HttpClientError && error.status === 429) {
    channelsRateLimitedUntil = Math.max(
      channelsRateLimitedUntil,
      errorUpdatedAt + (error.retryAfterMs ?? CHANNELS_DEFAULT_RATE_LIMIT_BACKOFF_MS)
    );
  }
  return channelsRateLimitedUntil > Date.now() ? channelsRateLimitedUntil : null;
}

/**
 * 取得追蹤的頻道列表
 * 輪詢與 WebSocket 推播並存：開台/關台與 channel.update 只推給
 * 已加入的頻道房間（每連線上限 50）；stats-update(-batch) 推到
 * 觀眾本人房間，不受頻道房間限制。refetchInterval 輪詢涵蓋
 * 未加入房間頻道的直播狀態，以及 totalWatchMinutes 等推播
 * 不帶的欄位。
 *
 * 遇 429 暫停輪詢，依 Retry-After 退避後再恢復輪詢（連線 60 秒／斷線 20 秒）；
 * 退避期間頁面的可見性 / socket 重連手動 refetch 也不打網路（直接沿用 429 錯誤），
 * 429 也不走 React Query 重試，避免在限流中繼續加量。
 */
export function useChannels({ socketConnected = false }: { socketConnected?: boolean } = {}) {
  const queryClient = useQueryClient();
  const pollIntervalMs = socketConnected
    ? CHANNELS_CONNECTED_POLL_INTERVAL_MS
    : CHANNELS_POLL_INTERVAL_MS;

  return useQuery<FollowedChannel[], Error>({
    queryKey: CHANNELS_QUERY_KEY,
    queryFn: async () => {
      const state = queryClient.getQueryState(CHANNELS_QUERY_KEY);
      const until = state ? getRateLimitedUntil(state.error, state.errorUpdatedAt) : null;
      const remaining = until === null ? 0 : until - Date.now();
      if (remaining > 0) {
        // error 可能已被 socket setQueryData 或無資料 refetch 清掉，
        // 只看模組變數截止時間；帶剩餘毫秒數維持原截止不被延長
        const message =
          state?.error instanceof HttpClientError ? state.error.message : "Rate limited";
        throw new HttpClientError(message, 429, remaining);
      }
      const fetchStartedAt = Date.now();
      lastChannelsFetchStartedAt = fetchStartedAt;
      const prevBeforeFetch = queryClient.getQueryData(CHANNELS_QUERY_KEY) as
        FollowedChannel[] | undefined;
      // 整份清單每 5 分鐘抓一次（更新觀看時數/留言數/離線頻道
      // 與搜尋母體），其間輪詢只抓直播中頻道，傳輸量隨直播數
      // 而非追蹤總數成長。尚無整份基準或本地清單為空時抓整份。
      const canLiveOnly =
        prevBeforeFetch !== undefined &&
        prevBeforeFetch.length > 0 &&
        lastFullChannelsFetchAt > 0 &&
        fetchStartedAt - lastFullChannelsFetchAt < CHANNELS_FULL_FETCH_INTERVAL_MS;
      if (canLiveOnly) {
        const live = await viewerApi.getFollowedChannels({ liveOnly: true });
        const prev = queryClient.getQueryData(CHANNELS_QUERY_KEY) as FollowedChannel[] | undefined;
        const mergedLive = prev ? mergeLiveChannels(live, prev) : null;
        if (mergedLive) {
          return mergeFollowedChannels(mergedLive, prev, fetchStartedAt);
        }
        // 回應含本地沒有的頻道，落到下方抓整份
      }
      const fresh = await viewerApi.getFollowedChannels();
      lastFullChannelsFetchAt = fetchStartedAt;
      // 合併移入 queryFn（await 後取 prev，含 fetch 期間
      // socket 寫入的即時欄位），不再用 inline select 每次 render 重跑。
      const prev = queryClient.getQueryData(CHANNELS_QUERY_KEY) as FollowedChannel[] | undefined;
      return mergeFollowedChannels(fresh, prev, fetchStartedAt);
    },
    staleTime: 15 * 1000, // 15 秒內視為新鮮
    gcTime: 5 * 60 * 1000, // 5 分鐘後清除快取
    refetchInterval: (query) => {
      const until = getRateLimitedUntil(query.state.error, query.state.errorUpdatedAt);
      if (until !== null) {
        return Math.max(until - Date.now(), MIN_BACKOFF_TICK_MS);
      }
      // 以實際抓取時間為錨，socket 更新重設計時器也不延後下一次輪詢；
      // 錨點間隔用當前連線狀態，斷線時剩餘時間以 20 秒重算，
      // 已超過就約 1 秒後抓，不會等滿連線時的 60 秒
      if (lastChannelsFetchStartedAt === 0) {
        return pollIntervalMs;
      }
      const remaining = lastChannelsFetchStartedAt + pollIntervalMs - Date.now();
      return Math.min(Math.max(remaining, MIN_BACKOFF_TICK_MS), pollIntervalMs);
    },
    // 與全域預設 retry: 1 相同，但 429 不重試
    retry: (failureCount, error) =>
      !(error instanceof HttpClientError && error.status === 429) && failureCount < 1,
    refetchIntervalInBackground: false, // 背景時不輪詢，節省資源
    refetchOnWindowFocus: false, // 避免與可見性手動刷新重複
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
      hiddenSections?: string[];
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
    queryFn: async () => {
      const data = await viewerApi.getChannelDetailAll(channelId, days, customRange);
      if (data && data.channelStats === null) throw new Error("Channel stats unavailable");
      return data;
    },
    staleTime: 60 * 1000, // 1 分鐘內視為新鮮（詳細頁資料變化較慢）
    gcTime: 10 * 60 * 1000, // 10 分鐘後清除快取
    // 全域 refetchOnMount:false 讓 staleTime 失效，
    // 重新進入詳細頁不重抓。覆寫為 true（過 staleTime 才抓）並
    // 停留頁面時每 60 秒更新
    refetchOnMount: true,
    refetchInterval: 60 * 1000,
    refetchIntervalInBackground: false,
    enabled: !!channelId, // 只有在有 channelId 時才執行查詢
    // 切換時間範圍時保留上一個範圍的資料（isPlaceholderData=true），
    // 頁面不再整頁 spinner 重掛。只在同一頻道內保留，換頻道不能顯示別台的資料。
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.queryKey[2] === channelId ? keepPreviousData(previousData) : undefined,
  });
}
