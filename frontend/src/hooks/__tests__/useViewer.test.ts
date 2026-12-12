import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";

import { HttpClientError } from "@/lib/api/httpClient";
import {
  viewerApi,
  type FollowedChannel,
  type GameStats,
  type ViewerChannelStats,
  type ViewerMessageStatsResponse,
  type ViewerTrendPoint,
} from "@/lib/api/viewer";
import {
  CHANNELS_DEFAULT_RATE_LIMIT_BACKOFF_MS,
  CHANNELS_POLL_INTERVAL_MS,
  mergeFollowedChannels,
  useChannelDetail,
  useChannels,
  useChannelStats,
} from "../useViewer";

jest.mock("@/lib/api/viewer", () => ({
  viewerApi: {
    getFollowedChannels: jest.fn(),
    getChannelDetailAll: jest.fn(),
    getChannelStats: jest.fn(),
  },
}));

const mockedViewerApi = viewerApi as jest.Mocked<typeof viewerApi>;

function createQueryClient(retry: boolean | number = false): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry,
        retryDelay: 1,
      },
    },
  });
}

function createWrapper(queryClient: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return React.createElement(QueryClientProvider, { client: queryClient }, children);
  };
}

function createChannel(overrides: Partial<FollowedChannel> = {}): FollowedChannel {
  return {
    id: "channel-1",
    channelName: "demo_channel",
    displayName: "Demo Channel",
    avatarUrl: "",
    category: "Just Chatting",
    isLive: true,
    viewerCount: 120,
    streamStartedAt: "2026-02-24T10:00:00.000Z",
    followedAt: "2026-01-01T00:00:00.000Z",
    tags: [],
    lastWatched: "2026-02-24T10:10:00.000Z",
    totalWatchMinutes: 90,
    messageCount: 25,
    ...overrides,
  };
}

describe("mergeFollowedChannels", () => {
  it("returns fresh channels when previous cache is missing", () => {
    const fresh = [createChannel()];

    expect(mergeFollowedChannels(fresh)).toEqual(fresh);
    expect(mergeFollowedChannels(fresh, [])).toEqual(fresh);
  });

  it("keeps fresh channel untouched when it has no matching previous channel", () => {
    const fresh = [createChannel({ id: "channel-a", viewerCount: 88 })];
    const previous = [createChannel({ id: "channel-b", viewerCount: 140 })];

    const merged = mergeFollowedChannels(fresh, previous);

    expect(merged[0]).toEqual(fresh[0]);
  });

  it("keeps monotonic totals when fresh payload is older", () => {
    const previous = [
      createChannel({
        totalWatchMinutes: 120,
        messageCount: 40,
      }),
    ];

    const fresh = [
      createChannel({
        totalWatchMinutes: 100,
        messageCount: 35,
      }),
    ];

    const merged = mergeFollowedChannels(fresh, previous);

    expect(merged[0].totalWatchMinutes).toBe(120);
    expect(merged[0].messageCount).toBe(40);
  });

  it("uses fresh totals when fresh payload is newer", () => {
    const previous = [
      createChannel({
        totalWatchMinutes: 100,
        messageCount: 20,
      }),
    ];

    const fresh = [
      createChannel({
        totalWatchMinutes: 130,
        messageCount: 28,
      }),
    ];

    const merged = mergeFollowedChannels(fresh, previous);

    expect(merged[0].totalWatchMinutes).toBe(130);
    expect(merged[0].messageCount).toBe(28);
  });

  it("uses max viewer count when both fresh and previous are live", () => {
    const previous = [createChannel({ viewerCount: 220, currentViewerCount: 200, isLive: true })];
    const fresh = [createChannel({ viewerCount: 180, currentViewerCount: 170, isLive: true })];

    const merged = mergeFollowedChannels(fresh, previous);

    expect(merged[0].viewerCount).toBe(220);
    expect(merged[0].currentViewerCount).toBe(220);
  });

  it("uses fresh viewer count when either side is offline", () => {
    const previous = [createChannel({ viewerCount: 220, isLive: true })];
    const fresh = [createChannel({ viewerCount: 80, isLive: false })];

    const merged = mergeFollowedChannels(fresh, previous);

    expect(merged[0].viewerCount).toBe(80);
    expect(merged[0].currentViewerCount).toBe(80);
  });

  it("falls back to previous title/game/start data when fresh fields are missing", () => {
    const previous = [
      createChannel({
        currentTitle: "Previous title",
        currentGameName: "Previous game",
        currentStreamStartedAt: "2026-02-24T09:00:00.000Z",
      }),
    ];
    const fresh = [
      createChannel({
        currentTitle: undefined,
        currentGameName: undefined,
        currentStreamStartedAt: undefined,
      }),
    ];

    const merged = mergeFollowedChannels(fresh, previous);

    expect(merged[0].currentTitle).toBe("Previous title");
    expect(merged[0].currentGameName).toBe("Previous game");
    expect(merged[0].currentStreamStartedAt).toBe("2026-02-24T09:00:00.000Z");
  });

  it("keeps zero-or-null viewer fields when merged viewer is zero", () => {
    const previous = [createChannel({ viewerCount: 0, currentViewerCount: 0, isLive: true })];
    const fresh = [
      createChannel({
        viewerCount: null,
        currentViewerCount: undefined,
        isLive: true,
      }),
    ];

    const merged = mergeFollowedChannels(fresh, previous);

    expect(merged[0].viewerCount).toBeNull();
    expect(merged[0].currentViewerCount).toBeUndefined();
  });

  it("uses fallback fields when numeric values are missing", () => {
    const previous = [
      createChannel({
        viewerCount: undefined,
        currentViewerCount: 92,
        totalWatchMinutes: undefined,
        messageCount: undefined,
        isLive: true,
      }),
    ];
    const fresh = [
      createChannel({
        viewerCount: undefined,
        currentViewerCount: 88,
        totalWatchMinutes: undefined,
        messageCount: undefined,
        isLive: true,
      }),
    ];

    const merged = mergeFollowedChannels(fresh, previous);

    expect(merged[0].viewerCount).toBe(92);
    expect(merged[0].currentViewerCount).toBe(92);
    expect(merged[0].totalWatchMinutes).toBe(0);
    expect(merged[0].messageCount).toBe(0);
  });

  it("defaults previous viewer count to zero when all previous viewer fields are missing", () => {
    const previous = [
      createChannel({
        viewerCount: undefined,
        currentViewerCount: undefined,
        isLive: true,
      }),
    ];
    const fresh = [
      createChannel({
        viewerCount: undefined,
        currentViewerCount: 11,
        isLive: true,
      }),
    ];

    const merged = mergeFollowedChannels(fresh, previous);

    expect(merged[0].viewerCount).toBe(11);
    expect(merged[0].currentViewerCount).toBe(11);
  });
});

describe("viewer hooks", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("useChannels merges current response with existing cache", async () => {
    const queryClient = createQueryClient();
    queryClient.setQueryData(
      ["viewer", "channels"],
      [createChannel({ viewerCount: 200 })],
      { updatedAt: Date.now() - 60_000 }
    );

    mockedViewerApi.getFollowedChannels.mockResolvedValue([createChannel({ viewerCount: 160 })]);

    const { result } = renderHook(() => useChannels(), {
      wrapper: createWrapper(queryClient),
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });

    expect(result.current.data?.[0].viewerCount).toBe(200);
    expect(mockedViewerApi.getFollowedChannels).toHaveBeenCalledTimes(1);
  });

  it("useChannels exposes query error state", async () => {
    const queryClient = createQueryClient(false);
    mockedViewerApi.getFollowedChannels.mockRejectedValue(new Error("channels failed"));

    const { result } = renderHook(() => useChannels(), {
      wrapper: createWrapper(queryClient),
    });

    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });

    expect(result.current.error?.message).toBe("channels failed");
  });

  it("useChannels retries and eventually succeeds", async () => {
    const queryClient = createQueryClient(1);
    mockedViewerApi.getFollowedChannels
      .mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce([createChannel({ id: "channel-retry" })]);

    const { result } = renderHook(() => useChannels(), {
      wrapper: createWrapper(queryClient),
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });

    expect(mockedViewerApi.getFollowedChannels).toHaveBeenCalledTimes(2);
    expect(result.current.data?.[0].id).toBe("channel-retry");
  });

  // 第 6 輪審查 CH N1：429 暫停輪詢、依 Retry-After 退避，退避期間手動 refetch 不打網路
  describe("useChannels rate-limit backoff", () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    function getRefetchInterval(queryClient: QueryClient): number {
      const query = queryClient.getQueryCache().find({ queryKey: ["viewer", "channels"] });
      if (!query) throw new Error("query not found");
      const option = query.observers[0].options.refetchInterval;
      if (typeof option !== "function") throw new Error("refetchInterval should be a function");
      return option(query as never) as number;
    }

    it("polls every 20 seconds while healthy", async () => {
      const queryClient = createQueryClient(false);
      mockedViewerApi.getFollowedChannels.mockResolvedValue([createChannel()]);
      const { result } = renderHook(() => useChannels(), { wrapper: createWrapper(queryClient) });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(getRefetchInterval(queryClient)).toBe(CHANNELS_POLL_INTERVAL_MS);
    });

    it("does not retry a 429, backs off by Retry-After, and skips the network meanwhile", async () => {
      // client 預設 retry 3：確認 429 由 hook 的 retry 判斷擋下
      const queryClient = createQueryClient(3);
      mockedViewerApi.getFollowedChannels
        .mockResolvedValueOnce([createChannel({ id: "kept" })])
        .mockRejectedValueOnce(new HttpClientError("rate limited", 429, 45_000))
        .mockResolvedValue([createChannel({ id: "fresh" })]);

      const { result } = renderHook(() => useChannels(), { wrapper: createWrapper(queryClient) });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      await act(async () => {
        await result.current.refetch();
      });
      await waitFor(() => expect(result.current.error).toBeInstanceOf(HttpClientError));
      expect(mockedViewerApi.getFollowedChannels).toHaveBeenCalledTimes(2);
      // 舊資料保留
      expect(result.current.data?.[0].id).toBe("kept");

      const interval = getRefetchInterval(queryClient);
      expect(interval).toBeGreaterThan(CHANNELS_POLL_INTERVAL_MS);
      expect(interval).toBeLessThanOrEqual(45_000);
      const until =
        queryClient.getQueryState(["viewer", "channels"])!.errorUpdatedAt + 45_000;

      // 退避期間的手動 refetch（可見性 / socket 重連）不打網路，也不延長截止時間
      await act(async () => {
        await result.current.refetch();
      });
      expect(mockedViewerApi.getFollowedChannels).toHaveBeenCalledTimes(2);
      const state = queryClient.getQueryState(["viewer", "channels"])!;
      const error = state.error as HttpClientError;
      expect(error.status).toBe(429);
      // 第 6 輪審查 FJ：errorUpdatedAt 在退避期間 refetch 可能有毫秒級漂移，
      // 斷言重點是截止時間不被延長一個 Retry-After，容許 1 秒誤差
      expect(state.errorUpdatedAt + (error.retryAfterMs ?? 0)).toBeLessThanOrEqual(until + 1000);
      expect(result.current.data?.[0].id).toBe("kept");

      // 退避期滿後恢復打網路與 20 秒輪詢
      const realNow = Date.now();
      jest.spyOn(Date, "now").mockReturnValue(realNow + 46_000);
      await act(async () => {
        await result.current.refetch();
      });
      expect(mockedViewerApi.getFollowedChannels).toHaveBeenCalledTimes(3);
      expect(result.current.data?.[0].id).toBe("fresh");
      expect(getRefetchInterval(queryClient)).toBe(CHANNELS_POLL_INTERVAL_MS);
    });

    it("falls back to a default backoff when Retry-After is missing", async () => {
      const queryClient = createQueryClient(false);
      mockedViewerApi.getFollowedChannels.mockRejectedValue(new HttpClientError("rl", 429));
      const { result } = renderHook(() => useChannels(), { wrapper: createWrapper(queryClient) });
      await waitFor(() => expect(result.current.isError).toBe(true));
      const interval = getRefetchInterval(queryClient);
      expect(interval).toBeGreaterThan(CHANNELS_DEFAULT_RATE_LIMIT_BACKOFF_MS - 5_000);
      expect(interval).toBeLessThanOrEqual(CHANNELS_DEFAULT_RATE_LIMIT_BACKOFF_MS);
    });

    it("keeps 20-second polling and retries for non-429 errors", async () => {
      const queryClient = createQueryClient(false);
      mockedViewerApi.getFollowedChannels
        .mockRejectedValueOnce(new HttpClientError("boom", 500))
        .mockRejectedValueOnce(new HttpClientError("boom", 500));
      const { result } = renderHook(() => useChannels(), { wrapper: createWrapper(queryClient) });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(mockedViewerApi.getFollowedChannels).toHaveBeenCalledTimes(2);
      expect(getRefetchInterval(queryClient)).toBe(CHANNELS_POLL_INTERVAL_MS);
    });
  });

  it("useChannelDetail does not run query when channelId is empty", () => {
    const queryClient = createQueryClient();

    const { result } = renderHook(() => useChannelDetail(""), {
      wrapper: createWrapper(queryClient),
    });

    expect(result.current.fetchStatus).toBe("idle");
    expect(mockedViewerApi.getChannelDetailAll).not.toHaveBeenCalled();
  });

  it("useChannelDetail fetches detail data with provided days", async () => {
    const queryClient = createQueryClient();
    const payload: {
      channelStats: ViewerChannelStats | null;
      messageStats: ViewerMessageStatsResponse | null;
      gameStats: GameStats[] | null;
      viewerTrends: ViewerTrendPoint[] | null;
    } = {
      channelStats: null,
      messageStats: null,
      gameStats: null,
      viewerTrends: null,
    };

    mockedViewerApi.getChannelDetailAll.mockResolvedValue(payload);

    const { result } = renderHook(() => useChannelDetail("channel-1", 7), {
      wrapper: createWrapper(queryClient),
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });

    expect(mockedViewerApi.getChannelDetailAll).toHaveBeenCalledWith("channel-1", 7, undefined);
    expect(result.current.data).toEqual(payload);
  });

  // 第 6 輪審查 BL：切換範圍保留舊資料，換頻道不保留
  it("useChannelDetail keeps previous range data as placeholder within the same channel", async () => {
    const queryClient = createQueryClient();
    const first = { channelStats: null, messageStats: null, gameStats: [], viewerTrends: [] };
    let resolveSecond!: (value: typeof first) => void;
    mockedViewerApi.getChannelDetailAll
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise((resolve) => (resolveSecond = resolve)));

    const { result, rerender } = renderHook(
      ({ days }: { days: number }) => useChannelDetail("channel-1", days),
      { wrapper: createWrapper(queryClient), initialProps: { days: 7 } }
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    rerender({ days: 30 });

    await waitFor(() => expect(result.current.isFetching).toBe(true));
    expect(result.current.isLoading).toBe(false);
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.data).toBe(first);

    const second = { ...first, gameStats: [] };
    resolveSecond(second);
    await waitFor(() => expect(result.current.isPlaceholderData).toBe(false));
    expect(result.current.data).toBe(second);
  });

  it("useChannelDetail does not reuse another channel's data as placeholder", async () => {
    const queryClient = createQueryClient();
    const first = { channelStats: null, messageStats: null, gameStats: [], viewerTrends: [] };
    mockedViewerApi.getChannelDetailAll
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise(() => {}));

    const { result, rerender } = renderHook(
      ({ channelId }: { channelId: string }) => useChannelDetail(channelId, 7),
      { wrapper: createWrapper(queryClient), initialProps: { channelId: "channel-1" } }
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    rerender({ channelId: "channel-2" });

    await waitFor(() => expect(result.current.isFetching).toBe(true));
    expect(result.current.isLoading).toBe(true);
    expect(result.current.isPlaceholderData).toBe(false);
    expect(result.current.data).toBeUndefined();
  });

  it("useChannelDetail exposes query error state", async () => {
    const queryClient = createQueryClient(false);
    mockedViewerApi.getChannelDetailAll.mockRejectedValue(new Error("detail failed"));

    const { result } = renderHook(() => useChannelDetail("channel-1"), {
      wrapper: createWrapper(queryClient),
    });

    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });

    expect(result.current.error?.message).toBe("detail failed");
  });

  it("useChannelStats does not run query when channelId is empty", () => {
    const queryClient = createQueryClient();

    const { result } = renderHook(() => useChannelStats(""), {
      wrapper: createWrapper(queryClient),
    });

    expect(result.current.fetchStatus).toBe("idle");
    expect(mockedViewerApi.getChannelStats).not.toHaveBeenCalled();
  });

  it("useChannelStats fetches stats with provided days", async () => {
    const queryClient = createQueryClient();
    const payload = {
      channel: {
        id: "channel-1",
        name: "demo_channel",
        displayName: "Demo Channel",
        avatarUrl: "",
        isLive: true,
        totalWatchHours: 10,
        totalMessages: 30,
        lastWatched: "2026-02-24T10:00:00.000Z",
      },
      dailyStats: [],
      summary: {
        totalWatchHours: 10,
        totalMessages: 30,
        totalEmotes: 0,
        sessionCount: 3,
        averageWatchMinutesPerDay: 60,
        firstWatchDate: "2026-02-22",
        lastWatchDate: "2026-02-24",
      },
    } satisfies ViewerChannelStats;

    mockedViewerApi.getChannelStats.mockResolvedValue(payload);

    const { result } = renderHook(() => useChannelStats("channel-1", 14), {
      wrapper: createWrapper(queryClient),
    });

    await waitFor(() => {
      expect(result.current.isSuccess).toBe(true);
    });

    expect(mockedViewerApi.getChannelStats).toHaveBeenCalledWith("channel-1", 14);
    expect(result.current.data).toEqual(payload);
  });

  it("useChannelStats exposes query error state", async () => {
    const queryClient = createQueryClient(false);
    mockedViewerApi.getChannelStats.mockRejectedValue(new Error("stats failed"));

    const { result } = renderHook(() => useChannelStats("channel-1"), {
      wrapper: createWrapper(queryClient),
    });

    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });

    expect(result.current.error?.message).toBe("stats failed");
  });
});
