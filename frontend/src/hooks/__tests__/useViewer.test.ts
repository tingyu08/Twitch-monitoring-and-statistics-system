import { omitUndefined, type PartialWithUndefined } from "../../lib/omit-undefined";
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
  CHANNELS_CONNECTED_POLL_INTERVAL_MS,
  CHANNELS_DEFAULT_RATE_LIMIT_BACKOFF_MS,
  CHANNELS_POLL_INTERVAL_MS,
  CHANNELS_FULL_FETCH_INTERVAL_MS,
  mergeFollowedChannels,
  mergeLiveChannels,
  resetChannelsRateLimitForTests,
  useChannelDetail,
  useChannels,
} from "../useViewer";

jest.mock("@/lib/api/viewer", () => ({
  viewerApi: {
    getFollowedChannels: jest.fn(),
    getChannelDetailAll: jest.fn(),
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

function createChannel(overrides: PartialWithUndefined<FollowedChannel> = {}): FollowedChannel {
  return omitUndefined<FollowedChannel>({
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
    isExternal: false,
    ...overrides,
  });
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

  // 數值以 fresh 為準，不取 max（觀眾數可下降、
  // 隱私清除歸零的 messageCount 不被舊值蓋回）
  it("uses fresh numeric values even when previous is higher (KW)", () => {
    const previous = [
      createChannel({ viewerCount: 220, totalWatchMinutes: 120, messageCount: 40 }),
    ];
    const fresh = [createChannel({ viewerCount: 160, totalWatchMinutes: 100, messageCount: 0 })];

    const merged = mergeFollowedChannels(fresh, previous);

    expect(merged[0]!.viewerCount).toBe(160);
    expect(merged[0]!.totalWatchMinutes).toBe(100);
    expect(merged[0]!.messageCount).toBe(0);
  });

  it("keeps fresh socket viewerCount over older poll cache (TP)", () => {
    const started = "2026-02-24T09:00:00.000Z";
    const previous = [
      createChannel({
        isLive: true,
        viewerCount: 130,
        streamStartedAt: started,
        viewerCountAt: Date.now(),
      }),
    ];
    const fresh = [createChannel({ isLive: true, viewerCount: 100, streamStartedAt: started })];
    expect(mergeFollowedChannels(fresh, previous)[0]!.viewerCount).toBe(130);
    const stale = [
      createChannel({
        isLive: true,
        viewerCount: 130,
        streamStartedAt: started,
        viewerCountAt: Date.now() - 200_000,
      }),
    ];
    expect(mergeFollowedChannels(fresh, stale)[0]!.viewerCount).toBe(100);
  });

  // 請求開始後到的開台/關台推播不被慢輪詢舊回應蓋回；請求在推播後開始則 fresh 為準
  it("keeps push live state newer than fetch start over stale poll (UP)", () => {
    const fetchStartedAt = 1_000_000;
    const onlinePush = [
      createChannel({ isLive: true, liveStatusAt: fetchStartedAt + 1000, viewerCount: 5 }),
    ];
    const staleOffline = [createChannel({ isLive: false, streamStartedAt: null, viewerCount: 0 })];
    const mergedOnline = mergeFollowedChannels(staleOffline, onlinePush, fetchStartedAt);
    expect(mergedOnline[0]!.isLive).toBe(true);
    expect(mergedOnline[0]!.viewerCount).toBe(5);

    const offlinePush = [
      createChannel({
        isLive: false,
        streamStartedAt: null,
        viewerCount: 0,
        liveStatusAt: fetchStartedAt + 1000,
      }),
    ];
    const staleOnline = [createChannel({ isLive: true, viewerCount: 99 })];
    expect(mergeFollowedChannels(staleOnline, offlinePush, fetchStartedAt)[0]!.isLive).toBe(false);
    // fetch 在推播之後開始：fresh 為準
    expect(mergeFollowedChannels(staleOnline, offlinePush, fetchStartedAt + 2000)[0]!.isLive).toBe(
      true
    );
  });

  // 請求開始後套用的 socket 留言增量不被慢輪詢舊快照蓋回；
  // 請求在增量之後開始則 fresh 為準（隱私清除歸零仍生效）
  it("keeps socket message delta newer than fetch start over stale poll (VA)", () => {
    const fetchStartedAt = 1_000_000;
    const previous = [createChannel({ messageCount: 28, messageCountAt: fetchStartedAt + 1000 })];
    const stale = [createChannel({ messageCount: 25 })];
    const merged = mergeFollowedChannels(stale, previous, fetchStartedAt);
    expect(merged[0]!.messageCount).toBe(28);
    expect(merged[0]!.messageCountAt).toBe(fetchStartedAt + 1000);
    // fetch 在增量之後開始：fresh 為準
    expect(mergeFollowedChannels(stale, previous, fetchStartedAt + 2000)[0]!.messageCount).toBe(25);
    // fresh 已含增量（>= 推播值）：用 fresh 且不保留時間戳
    const caughtUp = [createChannel({ messageCount: 30 })];
    const mergedCaughtUp = mergeFollowedChannels(caughtUp, previous, fetchStartedAt);
    expect(mergedCaughtUp[0]!.messageCount).toBe(30);
    expect(mergedCaughtUp[0]!.messageCountAt).toBeUndefined();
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

    expect(merged[0]!.currentTitle).toBe("Previous title");
    expect(merged[0]!.currentGameName).toBe("Previous game");
    expect(merged[0]!.currentStreamStartedAt).toBe("2026-02-24T09:00:00.000Z");
  });

  it("keeps fresh title/game/start data when present", () => {
    const previous = [
      createChannel({ currentTitle: "Previous title", currentGameName: "Previous game" }),
    ];
    const fresh = [
      createChannel({
        currentTitle: "Fresh title",
        currentGameName: "Fresh game",
        currentStreamStartedAt: "2026-02-24T10:00:00.000Z",
      }),
    ];

    const merged = mergeFollowedChannels(fresh, previous);

    expect(merged[0]).toEqual(fresh[0]);
  });

  // 特徵測試：拆分前先鎖住邊界行為，拆後不改仍須綠。
  it("falls back per-field when only some fresh socket fields are missing (AAX)", () => {
    const previous = [
      createChannel({
        currentTitle: "Previous title",
        currentGameName: "Previous game",
        currentStreamStartedAt: "2026-02-24T09:00:00.000Z",
      }),
    ];
    const fresh = [
      createChannel({
        currentTitle: "Fresh title",
        currentGameName: undefined,
        currentStreamStartedAt: undefined,
      }),
    ];
    const merged = mergeFollowedChannels(fresh, previous);
    expect(merged[0]!.currentTitle).toBe("Fresh title");
    expect(merged[0]!.currentGameName).toBe("Previous game");
    expect(merged[0]!.currentStreamStartedAt).toBe("2026-02-24T09:00:00.000Z");
  });

  it("does not keep push viewerCount for a different stream or offline side (AAX)", () => {
    const now = Date.now();
    const fresh = [
      createChannel({ viewerCount: 100, streamStartedAt: "2026-02-24T10:00:00.000Z" }),
    ];
    const differentStream = [
      createChannel({
        viewerCount: 130,
        streamStartedAt: "2026-02-24T09:00:00.000Z",
        viewerCountAt: now,
      }),
    ];
    expect(mergeFollowedChannels(fresh, differentStream)[0]!.viewerCount).toBe(100);
    const previousOffline = [
      createChannel({ isLive: false, viewerCount: 130, viewerCountAt: now }),
    ];
    expect(mergeFollowedChannels(fresh, previousOffline)[0]!.viewerCount).toBe(100);
    const freshOffline = [createChannel({ isLive: false, viewerCount: 0 })];
    const previousLive = [createChannel({ viewerCount: 130, viewerCountAt: now })];
    expect(mergeFollowedChannels(freshOffline, previousLive)[0]!.viewerCount).toBe(0);
  });

  it("does not keep push viewerCount at exactly the 180s freshness boundary (AAX)", () => {
    const now = 2_000_000;
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(now);
    try {
      const fresh = [createChannel({ viewerCount: 100 })];
      const atBoundary = [createChannel({ viewerCount: 130, viewerCountAt: now - 180_000 })];
      expect(mergeFollowedChannels(fresh, atBoundary)[0]!.viewerCount).toBe(100);
      const justInside = [createChannel({ viewerCount: 130, viewerCountAt: now - 179_999 })];
      expect(mergeFollowedChannels(fresh, justInside)[0]!.viewerCount).toBe(130);
    } finally {
      nowSpy.mockRestore();
    }
  });

  // 場次 key 必須用 channel 算、不能用 fallback 後的 merged
  it("compares stream key from fresh channel, not fallback-merged fields (AAX)", () => {
    const previous = [
      createChannel({
        streamStartedAt: null,
        currentStreamStartedAt: "2026-02-24T09:00:00.000Z",
        viewerCount: 5,
        viewerCountAt: Date.now(),
      }),
    ];
    const fresh = [
      createChannel({ streamStartedAt: null, currentStreamStartedAt: undefined, viewerCount: 100 }),
    ];
    expect(mergeFollowedChannels(fresh, previous)[0]!.viewerCount).toBe(100);

    const fetchStartedAt = 1_000_000;
    const previousPush = [
      createChannel({
        streamStartedAt: null,
        currentStreamStartedAt: "2026-02-24T09:00:00.000Z",
        viewerCount: 5,
        liveStatusAt: fetchStartedAt + 1000,
      }),
    ];
    expect(mergeFollowedChannels(fresh, previousPush, fetchStartedAt)[0]!.viewerCount).toBe(5);
  });

  it("keeps previous liveStatusAt even when fetch started later, adds no key otherwise (AAX)", () => {
    const fetchStartedAt = 1_000_000;
    const previous = [createChannel({ liveStatusAt: fetchStartedAt - 1000 })];
    const fresh = [createChannel()];
    expect(mergeFollowedChannels(fresh, previous, fetchStartedAt)[0]!.liveStatusAt).toBe(
      fetchStartedAt - 1000
    );
    const noPush = mergeFollowedChannels(fresh, [createChannel()], fetchStartedAt);
    expect(noPush[0]).not.toHaveProperty("liveStatusAt");
  });

  it("newer live push for a different stream overwrites, keeping fresh title if push has none (AAX)", () => {
    const fetchStartedAt = 1_000_000;
    const previous = [
      createChannel({
        streamStartedAt: "2026-02-24T11:00:00.000Z",
        currentStreamStartedAt: "2026-02-24T11:00:00.000Z",
        currentTitle: undefined,
        currentGameName: undefined,
        viewerCount: 7,
        currentViewerCount: 7,
        viewerCountAt: fetchStartedAt + 500,
        liveStatusAt: fetchStartedAt + 1000,
      }),
    ];
    const fresh = [
      createChannel({
        currentTitle: "Fresh title",
        currentGameName: "Fresh game",
        currentStreamStartedAt: "2026-02-24T10:00:00.000Z",
        viewerCount: 100,
      }),
    ];
    const merged = mergeFollowedChannels(fresh, previous, fetchStartedAt);
    expect(merged[0]!.streamStartedAt).toBe("2026-02-24T11:00:00.000Z");
    expect(merged[0]!.viewerCount).toBe(7);
    expect(merged[0]!.currentViewerCount).toBe(7);
    expect(merged[0]!.viewerCountAt).toBe(fetchStartedAt + 500);
    expect(merged[0]!.currentTitle).toBe("Fresh title");
    expect(merged[0]!.currentGameName).toBe("Fresh game");
  });

  it("offline push clears fresh currentStreamStartedAt (AAX)", () => {
    const fetchStartedAt = 1_000_000;
    const previous = [
      createChannel({
        isLive: false,
        streamStartedAt: null,
        currentStreamStartedAt: undefined,
        viewerCount: 0,
        liveStatusAt: fetchStartedAt + 1000,
      }),
    ];
    const fresh = [createChannel({ currentStreamStartedAt: "2026-02-24T10:00:00.000Z" })];
    const merged = mergeFollowedChannels(fresh, previous, fetchStartedAt);
    expect(merged[0]!.isLive).toBe(false);
    expect(merged[0]!.currentStreamStartedAt).toBeUndefined();
  });

  it("does not overwrite live state at the fetch-start boundary or when state is unchanged (AAX)", () => {
    const fetchStartedAt = 1_000_000;
    const atBoundary = [
      createChannel({ isLive: false, viewerCount: 0, liveStatusAt: fetchStartedAt }),
    ];
    const fresh = [createChannel({ viewerCount: 100 })];
    expect(mergeFollowedChannels(fresh, atBoundary, fetchStartedAt)[0]!.isLive).toBe(true);

    const sameState = [
      createChannel({
        currentTitle: "Push title",
        viewerCount: 5,
        liveStatusAt: fetchStartedAt + 1000,
      }),
    ];
    const freshTitled = [
      createChannel({
        currentTitle: "Fresh title",
        currentGameName: "Fresh game",
        currentStreamStartedAt: "2026-02-24T10:00:00.000Z",
        viewerCount: 100,
      }),
    ];
    const merged = mergeFollowedChannels(freshTitled, sameState, fetchStartedAt);
    expect(merged[0]!.viewerCount).toBe(100);
    expect(merged[0]!.currentTitle).toBe("Fresh title");
  });

  it("message delta boundaries: equal timestamps/counts and missing fetch start keep fresh (AAX)", () => {
    const fetchStartedAt = 1_000_000;
    const fresh = [createChannel({ messageCount: 25 })];
    const atBoundary = [createChannel({ messageCount: 28, messageCountAt: fetchStartedAt })];
    expect(mergeFollowedChannels(fresh, atBoundary, fetchStartedAt)[0]!.messageCount).toBe(25);
    const equalCount = [createChannel({ messageCount: 25, messageCountAt: fetchStartedAt + 1000 })];
    const mergedEqual = mergeFollowedChannels(fresh, equalCount, fetchStartedAt);
    expect(mergedEqual[0]!.messageCount).toBe(25);
    expect(mergedEqual[0]).not.toHaveProperty("messageCountAt");
    const newer = [createChannel({ messageCount: 28, messageCountAt: fetchStartedAt + 1000 })];
    expect(mergeFollowedChannels(fresh, newer)[0]!.messageCount).toBe(25);
    const livePush = [
      createChannel({ isLive: false, viewerCount: 0, liveStatusAt: fetchStartedAt + 1000 }),
    ];
    expect(mergeFollowedChannels(fresh, livePush)[0]!.isLive).toBe(true);
  });

  it("push overwrite copies all viewer fields without mutating frozen inputs (AAX)", () => {
    const now = Date.now();
    const previous = Object.freeze(
      createChannel({ viewerCount: 130, currentViewerCount: 131, viewerCountAt: now })
    );
    const fresh = Object.freeze(
      createChannel({
        viewerCount: 100,
        currentTitle: "Fresh title",
        currentGameName: "Fresh game",
        currentStreamStartedAt: "2026-02-24T10:00:00.000Z",
      })
    );
    const merged = mergeFollowedChannels([fresh], [previous]);
    expect(merged[0]).toStrictEqual({
      ...fresh,
      viewerCount: 130,
      currentViewerCount: 131,
      viewerCountAt: now,
    });
    expect(fresh.viewerCount).toBe(100);
  });

  // 後端先推換分類、整輪結束才清直播快照，期間的輪詢仍帶舊分類
  it("keeps a freshly pushed category over a stale poll within the 60s hold", () => {
    const now = 2_000_000;
    const nowSpy = jest.spyOn(Date, "now").mockReturnValue(now);
    try {
      const stale = [createChannel({ category: "Old Game" })];
      const justInside = mergeFollowedChannels(stale, [
        createChannel({ category: "New Game", categoryAt: now - 59_999 }),
      ]);
      expect(justInside[0]!.category).toBe("New Game");
      // 時間戳要一併帶著，保留期內的第二次輪詢才擋得住
      expect(justInside[0]!.categoryAt).toBe(now - 59_999);

      const expired = mergeFollowedChannels(stale, [
        createChannel({ category: "New Game", categoryAt: now - 60_000 }),
      ]);
      expect(expired[0]!.category).toBe("Old Game");
      expect(expired[0]).not.toHaveProperty("categoryAt");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("uses the polled category when none was pushed, the stream changed or it ended", () => {
    const now = Date.now();
    const fresh = [createChannel({ category: "Poll Game" })];
    const cases = [
      createChannel({ category: "Cached Game" }),
      createChannel({
        category: "Previous Stream Game",
        categoryAt: now,
        streamStartedAt: "2026-02-24T01:00:00.000Z",
      }),
      createChannel({ isLive: false, category: "Offline Push", categoryAt: now }),
    ];
    for (const previous of cases) {
      expect(mergeFollowedChannels(fresh, [previous])[0]!.category).toBe("Poll Game");
    }

    const ended = mergeFollowedChannels(
      [createChannel({ isLive: false, category: "Poll Game" })],
      [createChannel({ category: "Pushed Game", categoryAt: now })]
    );
    expect(ended[0]!.category).toBe("Poll Game");
  });

  // 開台推播晚於請求開始：直播狀態保留推播值，分類也要跟著保留
  it("keeps the pushed category together with a newer online push", () => {
    const fetchStartedAt = Date.now() - 1000;
    const pushed = createChannel({
      category: "Pushed Game",
      categoryAt: fetchStartedAt + 500,
      liveStatusAt: fetchStartedAt + 500,
    });
    const staleOffline = createChannel({
      isLive: false,
      streamStartedAt: null,
      viewerCount: 0,
      category: "Old Game",
    });
    const merged = mergeFollowedChannels([staleOffline], [pushed], fetchStartedAt);
    expect(merged[0]!.isLive).toBe(true);
    expect(merged[0]!.category).toBe("Pushed Game");
  });
});

describe("viewer hooks", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetChannelsRateLimitForTests();
  });

  it("useChannels uses fresh numeric values over existing cache (KW)", async () => {
    const queryClient = createQueryClient();
    queryClient.setQueryData(["viewer", "channels"], [createChannel({ viewerCount: 200 })], {
      updatedAt: Date.now() - 60_000,
    });

    mockedViewerApi.getFollowedChannels.mockResolvedValue([createChannel({ viewerCount: 160 })]);

    const { result } = renderHook(() => useChannels(), {
      wrapper: createWrapper(queryClient),
    });

    // 快取先以舊值 success，fetch 完成後才換成 fresh 數值
    await waitFor(() => {
      expect(result.current.data?.[0]!.viewerCount).toBe(160);
    });
    expect(mockedViewerApi.getFollowedChannels).toHaveBeenCalledTimes(1);
  });

  it("mergeLiveChannels 不在回應內的頻道設離線、保留統計欄位", () => {
    const prev = [
      createChannel({ id: "a", isLive: true, viewerCount: 10, totalWatchMinutes: 100 }),
      createChannel({ id: "b", isLive: true, viewerCount: 20, totalWatchMinutes: 200 }),
    ];
    const merged = mergeLiveChannels([createChannel({ id: "a", viewerCount: 99 })], prev);
    expect(merged?.[0]!.viewerCount).toBe(99);
    expect(merged?.[1]).toMatchObject({
      id: "b",
      isLive: false,
      viewerCount: 0,
      totalWatchMinutes: 200,
    });
    // 回應含本地沒有的 id 回 null，呼叫端改抓整份
    expect(mergeLiveChannels([createChannel({ id: "unknown" })], prev)).toBeNull();
  });

  it("useChannels 整份抓取後輪詢只抓 live，5 分鐘後再抓整份", async () => {
    const queryClient = createQueryClient(false);
    mockedViewerApi.getFollowedChannels
      .mockResolvedValueOnce([
        createChannel({ id: "a", isLive: true }),
        createChannel({ id: "b", isLive: true, viewerCount: 5 }),
      ])
      .mockResolvedValueOnce([createChannel({ id: "a", viewerCount: 42 })])
      .mockResolvedValueOnce([
        createChannel({ id: "a", viewerCount: 43 }),
        createChannel({ id: "b", isLive: false, viewerCount: 0 }),
      ]);
    const { result } = renderHook(() => useChannels(), { wrapper: createWrapper(queryClient) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockedViewerApi.getFollowedChannels.mock.calls[0]).toHaveLength(0);

    await act(async () => {
      await result.current.refetch();
    });
    expect(mockedViewerApi.getFollowedChannels).toHaveBeenNthCalledWith(2, { liveOnly: true });
    // b 不在 live 回應內設離線，a 用 fresh 觀眾數
    const cached = queryClient.getQueryData<FollowedChannel[]>(["viewer", "channels"]);
    expect(cached?.find((ch) => ch.id === "a")!.viewerCount).toBe(42);
    expect(cached?.find((ch) => ch.id === "b")!.isLive).toBe(false);

    const realNow = Date.now();
    const nowSpy = jest
      .spyOn(Date, "now")
      .mockReturnValue(realNow + CHANNELS_FULL_FETCH_INTERVAL_MS + 1000);
    try {
      await act(async () => {
        await result.current.refetch();
      });
    } finally {
      nowSpy.mockRestore();
    }
    expect(mockedViewerApi.getFollowedChannels.mock.calls[2]).toHaveLength(0);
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
    expect(result.current.data?.[0]!.id).toBe("channel-retry");
  });

  // 429 暫停輪詢、依 Retry-After 退避，退避期間手動 refetch 不打網路
  describe("useChannels rate-limit backoff", () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    function getRefetchInterval(queryClient: QueryClient): number {
      const query = queryClient.getQueryCache().find({ queryKey: ["viewer", "channels"] });
      if (!query) throw new Error("query not found");
      const option = query.observers[0]!.options.refetchInterval;
      if (typeof option !== "function") throw new Error("refetchInterval should be a function");
      return option(query as never) as number;
    }

    it("polls every 20 seconds while healthy", async () => {
      const queryClient = createQueryClient(false);
      mockedViewerApi.getFollowedChannels.mockResolvedValue([createChannel()]);
      const { result } = renderHook(() => useChannels(), { wrapper: createWrapper(queryClient) });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      // interval 以實際抓取時間為錨，剛抓完約剩 20 秒
      const interval = getRefetchInterval(queryClient);
      expect(interval).toBeLessThanOrEqual(CHANNELS_POLL_INTERVAL_MS);
      expect(interval).toBeGreaterThan(CHANNELS_POLL_INTERVAL_MS - 1000);
    });

    // socket setQueryData 重設計時器時，interval 依實際抓取時間縮短，
    // 推播間隔小於 20 秒也不會無限延後輪詢
    it("anchors poll interval to last fetch despite socket updates (VA)", async () => {
      const queryClient = createQueryClient(false);
      mockedViewerApi.getFollowedChannels.mockResolvedValue([createChannel()]);
      const { result } = renderHook(() => useChannels(), { wrapper: createWrapper(queryClient) });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      const realNow = Date.now();
      jest.spyOn(Date, "now").mockReturnValue(realNow + 15_000);
      act(() => {
        queryClient.setQueryData(["viewer", "channels"], [createChannel({ messageCount: 26 })]);
      });
      const interval = getRefetchInterval(queryClient);
      expect(interval).toBeLessThanOrEqual(5_000);
      expect(interval).toBeGreaterThan(4_000);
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
      expect(result.current.data?.[0]!.id).toBe("kept");

      const interval = getRefetchInterval(queryClient);
      expect(interval).toBeGreaterThan(CHANNELS_POLL_INTERVAL_MS);
      expect(interval).toBeLessThanOrEqual(45_000);
      const until = queryClient.getQueryState(["viewer", "channels"])!.errorUpdatedAt + 45_000;

      // 退避期間的手動 refetch（可見性 / socket 重連）不打網路，也不延長截止時間
      await act(async () => {
        await result.current.refetch();
      });
      expect(mockedViewerApi.getFollowedChannels).toHaveBeenCalledTimes(2);
      const state = queryClient.getQueryState(["viewer", "channels"])!;
      const error = state.error as HttpClientError;
      expect(error.status).toBe(429);
      // errorUpdatedAt 在退避期間 refetch 可能有毫秒級漂移，
      // 斷言重點是截止時間不被延長一個 Retry-After，容許 1 秒誤差
      expect(state.errorUpdatedAt + (error.retryAfterMs ?? 0)).toBeLessThanOrEqual(until + 1000);
      expect(result.current.data?.[0]!.id).toBe("kept");

      // 退避期滿後恢復打網路與 20 秒輪詢
      const realNow = Date.now();
      jest.spyOn(Date, "now").mockReturnValue(realNow + 46_000);
      await act(async () => {
        await result.current.refetch();
      });
      // 退避期滿先抓 live-only，回應含本地沒有的 id 再抓整份
      expect(mockedViewerApi.getFollowedChannels).toHaveBeenCalledTimes(4);
      expect(mockedViewerApi.getFollowedChannels).toHaveBeenNthCalledWith(3, { liveOnly: true });
      expect(result.current.data?.[0]!.id).toBe("fresh");
      expect(getRefetchInterval(queryClient)).toBe(CHANNELS_POLL_INTERVAL_MS);
    });

    // 429 後 socket setQueryData 清掉 error，退避期手動 refetch 仍不打網路
    it("keeps backing off after setQueryData clears the 429 error", async () => {
      const queryClient = createQueryClient(false);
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

      // socket 推播合併清掉 error
      act(() => {
        queryClient.setQueryData(["viewer", "channels"], [createChannel({ id: "kept" })]);
      });
      await act(async () => {
        await result.current.refetch();
      });
      expect(mockedViewerApi.getFollowedChannels).toHaveBeenCalledTimes(2);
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

    // socket 連線時輪詢放寬 60 秒
    it("polls every 60 seconds while socket is connected (WB)", async () => {
      const queryClient = createQueryClient(false);
      mockedViewerApi.getFollowedChannels.mockResolvedValue([createChannel()]);
      const { result } = renderHook(() => useChannels({ socketConnected: true }), {
        wrapper: createWrapper(queryClient),
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      const interval = getRefetchInterval(queryClient);
      expect(interval).toBeLessThanOrEqual(CHANNELS_CONNECTED_POLL_INTERVAL_MS);
      expect(interval).toBeGreaterThan(CHANNELS_CONNECTED_POLL_INTERVAL_MS - 1000);
    });

    // 連線中已過 30 秒才斷線，剩餘時間以 20 秒重算 → 約 1 秒後抓，
    // 不等滿 60 秒
    it("reschedules promptly when socket disconnects after 30s (WB)", async () => {
      const queryClient = createQueryClient(false);
      mockedViewerApi.getFollowedChannels.mockResolvedValue([createChannel()]);
      const { result, rerender } = renderHook(
        ({ socketConnected }: { socketConnected: boolean }) => useChannels({ socketConnected }),
        { wrapper: createWrapper(queryClient), initialProps: { socketConnected: true } }
      );
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      const realNow = Date.now();
      jest.spyOn(Date, "now").mockReturnValue(realNow + 30_000);
      rerender({ socketConnected: false });
      expect(getRefetchInterval(queryClient)).toBeLessThanOrEqual(1000);
    });

    // 連線中只過 5 秒就斷線，剩餘約 15 秒（20 秒節奏）
    it("keeps 20s cadence remainder when socket disconnects after 5s (WB)", async () => {
      const queryClient = createQueryClient(false);
      mockedViewerApi.getFollowedChannels.mockResolvedValue([createChannel()]);
      const { result, rerender } = renderHook(
        ({ socketConnected }: { socketConnected: boolean }) => useChannels({ socketConnected }),
        { wrapper: createWrapper(queryClient), initialProps: { socketConnected: true } }
      );
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      const realNow = Date.now();
      jest.spyOn(Date, "now").mockReturnValue(realNow + 5_000);
      rerender({ socketConnected: false });
      const interval = getRefetchInterval(queryClient);
      expect(interval).toBeLessThanOrEqual(15_000);
      expect(interval).toBeGreaterThan(14_000);
    });

    // 連線中遇 429 仍依 Retry-After 退避，不被 60 秒輪詢蓋掉
    it("still backs off by Retry-After while connected (WB)", async () => {
      const queryClient = createQueryClient(false);
      mockedViewerApi.getFollowedChannels
        .mockResolvedValueOnce([createChannel()])
        .mockRejectedValueOnce(new HttpClientError("rate limited", 429, 90_000));
      const { result } = renderHook(() => useChannels({ socketConnected: true }), {
        wrapper: createWrapper(queryClient),
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      await act(async () => {
        await result.current.refetch();
      });
      await waitFor(() => expect(result.current.error).toBeInstanceOf(HttpClientError));
      const interval = getRefetchInterval(queryClient);
      expect(interval).toBeGreaterThan(CHANNELS_CONNECTED_POLL_INTERVAL_MS);
      expect(interval).toBeLessThanOrEqual(90_000);
    });

    it("keeps 20-second polling and retries for non-429 errors", async () => {
      const queryClient = createQueryClient(false);
      mockedViewerApi.getFollowedChannels
        .mockRejectedValueOnce(new HttpClientError("boom", 500))
        .mockRejectedValueOnce(new HttpClientError("boom", 500));
      const { result } = renderHook(() => useChannels(), { wrapper: createWrapper(queryClient) });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(mockedViewerApi.getFollowedChannels).toHaveBeenCalledTimes(2);
      // 以實際抓取時間為錨，剛失敗約剩 20 秒（不立即重打）
      const interval = getRefetchInterval(queryClient);
      expect(interval).toBeLessThanOrEqual(CHANNELS_POLL_INTERVAL_MS);
      expect(interval).toBeGreaterThan(CHANNELS_POLL_INTERVAL_MS - 1000);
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
      hiddenSections: [];
    } = {
      channelStats: {} as never,
      messageStats: null,
      gameStats: null,
      viewerTrends: null,
      hiddenSections: [],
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

  // 切換範圍保留舊資料，換頻道不保留
  it("useChannelDetail keeps previous range data as placeholder within the same channel", async () => {
    const queryClient = createQueryClient();
    const first = {
      channelStats: {} as never,
      messageStats: null,
      gameStats: [],
      viewerTrends: [],
      hiddenSections: [] as never[],
    };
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
    const first = {
      channelStats: {} as never,
      messageStats: null,
      gameStats: [],
      viewerTrends: [],
      hiddenSections: [] as never[],
    };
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
});
