import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import ViewerDashboardPage from "../page";

const mockPush = jest.fn();
const mockPrefetch = jest.fn();
const mockRefetchChannels = jest.fn();
const mockSetQueryData = jest.fn();
const mockSetListenChannels = jest.fn();
const mockJoinChannel = jest.fn();
const mockLeaveChannel = jest.fn();
const mockLogout = jest.fn();
const mockUseChannels = jest.fn();

const socketHandlers = new Map<string, (...args: unknown[]) => void>();

let mockAuthLoading = false;
let mockAuthUnknown = false;
interface MockAuthUser {
  role: string;
  displayName: string;
  twitchUserId: string;
  viewerId?: string;
  avatarUrl?: string;
  grantedScopes?: string[];
}

interface MockChannel {
  id: string;
  channelName: string;
  displayName: string;
  avatarUrl: string;
  category: string;
  isLive: boolean;
  viewerCount: number | null;
  streamStartedAt: string | null;
  followedAt: string | null;
  tags: string[];
  lastWatched: string | null;
  totalWatchMinutes: number;
  messageCount: number;
}

let mockAuthUser: MockAuthUser | null = null;
let mockChannels: MockChannel[] | null | undefined = [];
let mockChannelsLoading = false;
let mockChannelsError: Error | null = null;
// fetchStatus/failureReason 供背景失敗 polite 與首載等待判定
let mockFetchStatus: "fetching" | "paused" | "idle" = "idle";
let mockFailureReason: Error | null = null;
let mockSocketConnected = false;
let mockSocket: { on: jest.Mock; off: jest.Mock } | null = null;
// 特徵測試：可換 join/leave identity 與穩定 queryClient
let mockJoinChannelFn: jest.Mock = mockJoinChannel;
let mockLeaveChannelFn: jest.Mock = mockLeaveChannel;
let mockStableQueryClient: { setQueryData: jest.Mock } | null = null;

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, prefetch: mockPrefetch }),
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, string | number>) => {
    if (values) {
      return `${key}:${JSON.stringify(values)}`;
    }
    return key;
  },
  useLocale: () => "en",
}));

jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => ({
    user: mockAuthUser,
    loading: mockAuthLoading,
    authUnknown: mockAuthUnknown,
    logout: mockLogout,
  }),
}));

jest.mock("@/lib/api/auth", () => ({
  isViewer: (user: { role?: string }) => user?.role === "viewer",
}));

jest.mock("@/lib/api/viewer", () => ({
  viewerApi: {
    setListenChannels: (...args: unknown[]) => mockSetListenChannels(...args),
  },
}));

jest.mock("@/hooks/useViewer", () => ({
  useChannels: (options?: { socketConnected?: boolean }) => {
    mockUseChannels(options);
    return {
      data: mockChannels,
      isLoading: mockChannelsLoading,
      error: mockChannelsError,
      fetchStatus: mockFetchStatus,
      failureReason: mockFailureReason,
      refetch: mockRefetchChannels,
    };
  },
}));

jest.mock("@/lib/socket", () => ({
  useSocket: () => ({
    socket: mockSocket,
    connected: mockSocketConnected,
    joinChannel: mockJoinChannelFn,
    leaveChannel: mockLeaveChannelFn,
  }),
}));

jest.mock("@tanstack/react-query", () => ({
  // 預設每次 render 回新物件（既有行為）；特徵測試可切穩定物件比照正式環境
  useQueryClient: () => mockStableQueryClient ?? { setQueryData: mockSetQueryData },
}));

jest.mock("@/components", () => ({
  DashboardHeader: () => <div data-testid="dashboard-header-stub" />,
}));

jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
    // eslint-disable-next-line @next/next/no-img-element -- 測試 mock next/image 本體
    <img {...props} alt={props.alt || ""} />
  ),
}));

describe("ViewerDashboardPage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-03-12T12:00:00.000Z"));
    // 預設成功（真實 API 成功時回 { success: true, ... }，失敗回 null）
    mockSetListenChannels.mockResolvedValue({ success: true, message: "ok", listening: [] });

    mockAuthLoading = false;
    mockAuthUnknown = false;
    // handleRetry await refetch 結果，mock 須回 QueryObserverResult 形狀
    mockRefetchChannels.mockResolvedValue({ isError: false });
    mockAuthUser = {
      role: "viewer",
      displayName: "Viewer User",
      twitchUserId: "tv-1",
      viewerId: "viewer-1",
      avatarUrl: "https://example.com/viewer.png",
    };
    mockChannelsLoading = false;
    mockChannelsError = null;
    mockFetchStatus = "idle";
    mockFailureReason = null;
    mockChannels = [];
    mockSocketConnected = false;
    mockJoinChannelFn = mockJoinChannel;
    mockLeaveChannelFn = mockLeaveChannel;
    mockStableQueryClient = null;
    socketHandlers.clear();
    mockSocket = {
      on: jest.fn((event, handler) => {
        socketHandlers.set(event, handler);
      }),
      off: jest.fn((event) => {
        socketHandlers.delete(event);
      }),
    };

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    Object.defineProperty(window, "sessionStorage", {
      value: { setItem: jest.fn() },
      configurable: true,
    });
    window.scrollTo = jest.fn();
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  // socket 連線狀態要傳給 useChannels 調整輪詢
  it("passes socketConnected to useChannels (WB)", () => {
    mockSocketConnected = true;
    render(<ViewerDashboardPage />);
    expect(mockUseChannels).toHaveBeenCalledWith({ socketConnected: true });
  });

  it("shows a spinner while auth or channels are loading", () => {
    mockAuthLoading = true;
    const { rerender } = render(<ViewerDashboardPage />);

    expect(document.querySelector(".animate-spin")).toBeTruthy();

    mockAuthLoading = false;
    mockChannelsLoading = true;
    rerender(<ViewerDashboardPage />);

    expect(document.querySelector(".animate-spin")).toBeTruthy();
  });

  it("redirects and returns null when unauthenticated", async () => {
    mockAuthUser = null;
    render(<ViewerDashboardPage />);

    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith("/");
    });
  });

  it("renders channels, sorting, search, pagination, and desktop actions", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    mockChannels = buildChannels();

    render(<ViewerDashboardPage />);

    expect(screen.getByTestId("dashboard-header-stub")).toBeInTheDocument();
    expect(screen.getByText(/viewer.welcome/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "nav.settings" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "common.logout" })).toBeInTheDocument();

    expect(screen.getByRole("button", { name: /Live Alpha/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Live Beta/i })).toBeInTheDocument();
    expect(screen.getAllByText("viewer.watchNow").length).toBeGreaterThan(0);
    expect(screen.getAllByText("viewer.streamDuration").length).toBeGreaterThan(0);
    expect(screen.getAllByText("viewer.lastWatched").length).toBeGreaterThan(0);
    expect(screen.getByText("N/A")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "nav.settings" }));
    expect(mockPush).toHaveBeenCalledWith("/dashboard/viewer/settings");
    await user.click(screen.getByRole("button", { name: "common.logout" }));
    expect(mockLogout).toHaveBeenCalled();

    const liveAlphaCard = screen.getByRole("button", { name: /Live Alpha/i });
    // 手機沒有明寫單欄時，欄寬由卡片內容撐開，長分類會讓整頁可橫向捲動
    expect(liveAlphaCard.parentElement).toHaveClass("grid-cols-1");
    fireEvent.keyDown(liveAlphaCard, { key: "Enter" });
    fireEvent.keyDown(liveAlphaCard, { key: " " });
    expect(mockPush).toHaveBeenCalledWith("/dashboard/viewer/live-a");

    const watchNowLinks = screen.getAllByRole("link", { name: "viewer.watchNow" });
    expect(watchNowLinks[1]).toHaveAttribute("href", "https://twitch.tv/livealpha");

    const search = screen.getByPlaceholderText("viewer.searchPlaceholder");
    // 搜尋框不只有 placeholder，要有可讀標籤
    expect(screen.getByLabelText("viewer.searchPlaceholder")).toBe(search);
    await user.type(search, "zzzzz");
    expect(screen.getByText("viewer.noChannels")).toBeInTheDocument();

    await user.clear(search);
    await user.type(search, "pager");
    expect(screen.getByText(/viewer.pageInfo/)).toBeInTheDocument();
    expect(screen.getByText("...")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "2" }));
    expect(window.scrollTo).toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /viewer.nextPage/ }));
    await user.click(screen.getByRole("button", { name: /viewer.prevPage/ }));
  });

  // join 當頁 + 開台頻道（<= 50），換頁時先 leave 再 join。
  // 餘額以其餘追蹤頻道補滿至 50。
  it("joins page, live, then filler channel rooms (<= 50) and diffs on page change", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    mockChannels = buildChannels(); // 163 筆，2 筆開台
    const order: string[] = [];
    mockJoinChannel.mockImplementation((id: string) => order.push(`join:${id}`));
    mockLeaveChannel.mockImplementation((id: string) => order.push(`leave:${id}`));

    const { rerender } = render(<ViewerDashboardPage />);

    // 當頁 24（含 2 開台）後，以其餘追蹤頻道依清單順序補滿至 50
    // （off-a、pager-0 ~ pager-24），總數仍不超過 50（舊行為會對全部 163 個頻道 join）。
    expect(mockJoinChannel).toHaveBeenCalledTimes(50);
    expect(mockJoinChannel).toHaveBeenCalledWith("live-a");
    expect(mockJoinChannel).toHaveBeenCalledWith("pager-0");
    expect(mockJoinChannel).not.toHaveBeenCalledWith("pager-100");
    expect(mockLeaveChannel).not.toHaveBeenCalled();

    // 內容不變的 rerender 不重送
    rerender(<ViewerDashboardPage />);
    expect(mockJoinChannel).toHaveBeenCalledTimes(50);

    order.length = 0;
    await user.click(screen.getByRole("button", { name: "2" }));

    const leaves = order.filter((e) => e.startsWith("leave:"));
    const joins = order.filter((e) => e.startsWith("join:"));
    // 開台頻道留著；第 1 頁 22 個離線頻道 + 補位尾端 2 個（pager-23/24）離開，第 2 頁 24 個加入
    expect(leaves).toHaveLength(24);
    expect(leaves).not.toContain("leave:live-a");
    expect(leaves).not.toContain("leave:live-b");
    expect(joins).toHaveLength(24);
    // 先 leave 再 join：前 24 筆都是 leave
    expect(order.slice(0, 24).every((e) => e.startsWith("leave:"))).toBe(true);

    // 不在當頁、也不在補位範圍的頻道開台後要加入房間（開台優先於補位）
    const farChannel = mockChannels.find((ch) => ch.id === "pager-100");
    expect(joins).not.toContain("join:pager-100");
    mockChannels = mockChannels.map((ch) => (ch === farChannel ? { ...ch, isLive: true } : ch));
    rerender(<ViewerDashboardPage />);
    expect(mockJoinChannel).toHaveBeenCalledWith("pager-100");

    mockJoinChannel.mockReset();
    mockLeaveChannel.mockReset();
  });

  it("renders empty states for followed list and non-viewer fallback welcome", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    mockAuthUser = { role: "streamer", displayName: "Streamer Person", twitchUserId: "st-1" };
    render(<ViewerDashboardPage />);

    expect(screen.getByText(/viewer.welcomeGuest/)).toBeInTheDocument();
    expect(screen.getByText("viewer.noFollowedChannels")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "viewer.exploreStreamers" })).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText("viewer.searchPlaceholder"), "abc");
    expect(screen.getByText("viewer.noChannels")).toBeInTheDocument();
  });

  // 授權失效後清單停在舊內容，外觀與正常清單相同，必須說明
  it("授權失效時在既有清單上方說明並提供重新授權", () => {
    mockAuthUser = { ...mockAuthUser!, grantedScopes: [] };
    mockChannels = [buildChannels()[0]!];
    render(<ViewerDashboardPage />);

    expect(screen.getByRole("alert")).toHaveTextContent("viewer.followReauthDescription");
    expect(screen.getByRole("button", { name: "streamer.reauthorizeButton" })).toBeInTheDocument();
    expect(screen.getByText("Live Alpha")).toBeInTheDocument();
  });

  it("renders query errors and safely handles undefined channel data", async () => {
    mockChannels = undefined;
    mockChannelsError = new Error("channels failed");

    render(<ViewerDashboardPage />);

    // 不再直接顯示英文 message，改在地化（mock t 回鍵名）
    expect(screen.getByText("generic")).toBeInTheDocument();
    // 載入失敗不再誤顯示未追蹤，改顯示失敗+重試
    expect(screen.getByText("viewer.loadFailed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "viewer.retry" })).toBeInTheDocument();
  });

  it("handles socket updates, visibility refetch, listen notifications, and cleanup", async () => {
    mockChannels = buildChannels().slice(0, 3);
    mockSocketConnected = true;

    mockSetQueryData.mockImplementation((_key, updater) => {
      mockChannels = updater(mockChannels);
      return mockChannels;
    });

    const { rerender, unmount } = render(<ViewerDashboardPage />);

    await waitFor(() => {
      expect(mockRefetchChannels).toHaveBeenCalled();
      expect(mockSetListenChannels).toHaveBeenCalledWith([
        { channelName: "livealpha", isLive: true },
        { channelName: "livebeta", isLive: true },
      ]);
      expect(mockJoinChannel).toHaveBeenCalledWith("live-a");
      expect(mockJoinChannel).toHaveBeenCalledWith("live-b");
      expect(mockJoinChannel).toHaveBeenCalledWith("off-a");
    });

    act(() => {
      socketHandlers.get("stream.online")?.({
        channelId: "off-a",
        channelName: "offa",
        title: "Now Live",
        gameName: "Action",
        viewerCount: 55,
        startedAt: "2026-03-12T10:00:00.000Z",
      });
      jest.runOnlyPendingTimers();
    });
    expect(mockChannels.find((ch) => ch.id === "off-a")?.isLive).toBe(true);

    act(() => {
      socketHandlers.get("stream.offline")?.({ channelId: "live-a", channelName: "livealpha" });
      jest.runOnlyPendingTimers();
    });
    expect(mockChannels.find((ch) => ch.id === "live-a")?.isLive).toBe(false);

    act(() => {
      socketHandlers.get("channel.update")?.({
        channelId: "live-b",
        viewerCount: 99,
        title: "Updated",
      });
      socketHandlers.get("stats-update")?.({ channelId: "live-b", messageCountDelta: 5 });
      socketHandlers.get("stats-update-batch")?.({
        updates: [{ channelId: "live-b", messageCountDelta: 4 }],
      });
      socketHandlers.get("stats-update-batch")?.({
        updates: [{ channelId: "live-b", messageCountDelta: 0 }],
      });
      jest.runOnlyPendingTimers();
    });
    expect(mockChannels.find((ch) => ch.id === "live-b")?.messageCount).toBe(29);

    document.dispatchEvent(new Event("visibilitychange"));
    expect(mockRefetchChannels).toHaveBeenCalledTimes(2);

    const nextChannels = mockChannels.filter((ch) => ch.id !== "off-a");
    mockChannels = nextChannels;
    rerender(<ViewerDashboardPage />);
    expect(mockLeaveChannel).toHaveBeenCalledWith("off-a");

    unmount();
    expect(mockLeaveChannel).toHaveBeenCalledWith("live-a");
    expect(mockLeaveChannel).toHaveBeenCalledWith("live-b");
  });

  it("covers no-op realtime and duplicate notification branches", async () => {
    mockChannels = buildChannels().slice(0, 2);
    mockSocketConnected = true;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });

    mockSetQueryData.mockImplementation((_key, updater) => updater(undefined));

    const { rerender, unmount } = render(<ViewerDashboardPage />);

    act(() => {
      socketHandlers.get("stats-update")?.({ channelId: "live-a", messageCountDelta: 0 });
      socketHandlers.get("stats-update-batch")?.({});
      socketHandlers.get("channel.update")?.({ channelId: "missing", viewerCount: 1 });
      socketHandlers.get("stream.offline")?.({ channelId: "missing", channelName: "none" });
      socketHandlers.get("stream.offline")?.({ channelId: "off-a", channelName: "offa" });
      jest.runOnlyPendingTimers();
    });

    mockRefetchChannels.mockClear();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(mockRefetchChannels).not.toHaveBeenCalled();

    mockChannels = [...mockChannels];
    rerender(<ViewerDashboardPage />);
    expect(mockSetListenChannels).toHaveBeenCalledTimes(1);

    act(() => {
      socketHandlers.get("stream.online")?.({ channelName: "livealpha" });
      unmount();
    });
  });

  // 通知失敗（回 null）要還原去重 key，下次輪詢同一清單仍會重送；
  // 成功之後同一清單則不再重送。
  it("re-sends listen channels on the next poll when the previous notification failed", async () => {
    mockChannels = buildChannels().slice(0, 2);
    mockSetListenChannels.mockResolvedValueOnce(null);

    const { rerender } = render(<ViewerDashboardPage />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockSetListenChannels).toHaveBeenCalledTimes(1);

    mockChannels = [...mockChannels];
    rerender(<ViewerDashboardPage />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockSetListenChannels).toHaveBeenCalledTimes(2);

    mockChannels = [...mockChannels];
    rerender(<ViewerDashboardPage />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockSetListenChannels).toHaveBeenCalledTimes(2);
  });

  it("updates channels by channelName and tolerates null channel collections", async () => {
    mockChannels = buildChannels().slice(0, 2);
    mockSocketConnected = true;
    mockSetQueryData.mockImplementation((_key, updater) => {
      mockChannels = updater(mockChannels);
      return mockChannels;
    });

    const { rerender } = render(<ViewerDashboardPage />);

    act(() => {
      socketHandlers.get("channel.update")?.({
        channelName: "livebeta",
        viewerCount: 77,
        title: "By name update",
      });
      socketHandlers.get("stream.online")?.({
        channelName: "livebeta",
        viewerCount: 88,
        startedAt: "2026-03-12T10:00:00.000Z",
      });
      jest.runOnlyPendingTimers();
    });

    expect(mockChannels.find((channel) => channel.id === "live-b")?.viewerCount).toBe(88);

    mockChannels = null;
    rerender(<ViewerDashboardPage />);

    expect(screen.getByText("viewer.noFollowedChannels")).toBeInTheDocument();
  });

  it("matches offline updates by channel name and skips listen notifications for offline-only lists", async () => {
    mockChannels = buildChannels().map((channel) => ({ ...channel, isLive: false }));
    mockSocketConnected = true;
    mockSetQueryData.mockImplementation((_key, updater) => {
      mockChannels = updater(mockChannels);
      return mockChannels;
    });

    render(<ViewerDashboardPage />);

    expect(mockSetListenChannels).not.toHaveBeenCalled();

    act(() => {
      socketHandlers.get("stream.offline")?.({ channelName: "livealpha" });
      jest.runOnlyPendingTimers();
    });

    expect(mockChannels.find((channel) => channel.id === "live-a")?.isLive).toBe(false);
  });

  it("flushes matched realtime mutations without writing session cache", async () => {
    mockChannels = buildChannels().slice(0, 2);
    mockSocketConnected = true;
    mockSetQueryData.mockImplementation((_key, updater) => {
      mockChannels = updater(mockChannels);
      return mockChannels;
    });

    render(<ViewerDashboardPage />);

    await waitFor(() => {
      expect(mockSetListenChannels).toHaveBeenCalledWith([
        { channelName: "livealpha", isLive: true },
        { channelName: "livebeta", isLive: true },
      ]);
    });

    act(() => {
      socketHandlers.get("channel.update")?.({
        channelName: "livealpha",
        viewerCount: 123,
        title: "Changed title",
      });
      jest.advanceTimersByTime(200);
    });

    expect(mockChannels.find((channel) => channel.id === "live-a")?.viewerCount).toBe(123);
    // 追蹤清單不再寫入 sessionStorage
    expect(window.sessionStorage.setItem).not.toHaveBeenCalled();
  });

  // 驗到卡片文字：只更新 currentGameName 時卡片不會換分類
  it("shows the new category on the card right after a channel.update push", () => {
    mockChannels = buildChannels().slice(0, 1);
    mockSocketConnected = true;
    mockSetQueryData.mockImplementation((_key, updater) => {
      mockChannels = updater(mockChannels);
      return mockChannels;
    });

    const { rerender } = render(<ViewerDashboardPage />);
    const card = screen.getByRole("button", { name: /Live Alpha/i });
    expect(card).toHaveTextContent("RPG");

    act(() => {
      socketHandlers.get("channel.update")?.({ channelId: "live-a", gameName: "Chess" });
      jest.advanceTimersByTime(200);
    });
    rerender(<ViewerDashboardPage />);

    expect(card).toHaveTextContent("Chess");
    expect(card).not.toHaveTextContent("RPG");
  });

  // 特徵測試（拆分前先鎖行為）：join/leave identity 變更時，
  // cleanup effect 先用舊 leave 全部離開並清空紀錄，diff effect 再用新 join
  // 全部加入；兩 effect 與 joinedChannelIdsRef 不可合併或改空依賴。
  it("leaves all rooms with old leaveChannel and rejoins with new joinChannel on identity change", () => {
    mockChannels = buildChannels().slice(0, 3);

    const { rerender } = render(<ViewerDashboardPage />);
    expect(mockJoinChannel).toHaveBeenCalledTimes(3);

    const nextJoinChannel = jest.fn();
    const nextLeaveChannel = jest.fn();
    mockJoinChannelFn = nextJoinChannel;
    mockLeaveChannelFn = nextLeaveChannel;
    rerender(<ViewerDashboardPage />);

    expect(mockLeaveChannel).toHaveBeenCalledTimes(3);
    expect(mockLeaveChannel).toHaveBeenCalledWith("live-a");
    expect(mockLeaveChannel).toHaveBeenCalledWith("live-b");
    expect(mockLeaveChannel).toHaveBeenCalledWith("off-a");
    expect(nextJoinChannel).toHaveBeenCalledTimes(3);
    expect(nextJoinChannel).toHaveBeenCalledWith("live-a");
    expect(nextJoinChannel).toHaveBeenCalledWith("live-b");
    expect(nextJoinChannel).toHaveBeenCalledWith("off-a");
    expect(nextLeaveChannel).not.toHaveBeenCalled();
    expect(mockJoinChannel).toHaveBeenCalledTimes(3);
  });

  // 正式環境 queryClient 穩定，rerender 不得重訂閱 socket
  // 事件，且 180ms 待套用更新跨 rerender 不得遺失（舊 mock 每次回新物件，
  // 測不到依賴抽壞的情況）。
  it("does not resubscribe socket handlers or drop pending updates on rerender with stable queryClient", () => {
    mockChannels = buildChannels().slice(0, 2);
    mockSocketConnected = true;
    mockStableQueryClient = { setQueryData: mockSetQueryData };
    mockSetQueryData.mockImplementation((_key, updater) => {
      mockChannels = updater(mockChannels);
      return mockChannels;
    });

    const { rerender } = render(<ViewerDashboardPage />);
    expect(mockSocket?.on).toHaveBeenCalledTimes(5);

    act(() => {
      socketHandlers.get("channel.update")?.({ channelId: "live-a", viewerCount: 321 });
    });
    rerender(<ViewerDashboardPage />);
    expect(mockSocket?.on).toHaveBeenCalledTimes(5);
    expect(mockSocket?.off).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(200);
    });
    expect(mockSetQueryData).toHaveBeenCalledTimes(1);
    expect(mockChannels.find((ch) => ch.id === "live-a")?.viewerCount).toBe(321);
  });

  // 有待套用更新時卸載，flush timer 必須清掉，不再 setQueryData。
  it("does not flush pending socket updates after unmount", () => {
    mockChannels = buildChannels().slice(0, 2);
    mockSocketConnected = true;

    const { unmount } = render(<ViewerDashboardPage />);

    act(() => {
      socketHandlers.get("channel.update")?.({ channelId: "live-a", viewerCount: 999 });
    });
    unmount();
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(mockSetQueryData).not.toHaveBeenCalled();
  });

  // 翻到第 2 頁後搜尋，searchQuery effect 把頁碼重置回第 1 頁
  // （不可順手改寫進 onChange，會改變 join/leave 次序）。
  it("resets to first page when searching after paging to page 2", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    mockChannels = buildChannels();

    render(<ViewerDashboardPage />);
    await user.click(screen.getByRole("button", { name: "2" }));
    expect(screen.getByText(/"current":2/)).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText("viewer.searchPlaceholder"), "pager");
    expect(screen.getByText(/"current":1/)).toBeInTheDocument();
  });

  // 舊的 setListenChannels 晚到失敗，
  // 不得把去重 key 還原成舊值蓋掉較新清單，否則同清單會重複通知。
  it("does not let a stale failed listen notification overwrite the newer dedupe key", async () => {
    mockChannels = buildChannels().slice(0, 2);
    const resolvers: Array<(value: unknown) => void> = [];
    mockSetListenChannels.mockImplementation(
      () => new Promise((resolve) => resolvers.push(resolve))
    );

    const { rerender } = render(<ViewerDashboardPage />);
    expect(mockSetListenChannels).toHaveBeenCalledTimes(1);

    // 清單變更（live-b 下線）→ 較新通知送出並先成功
    mockChannels = mockChannels.map((ch) => (ch.id === "live-b" ? { ...ch, isLive: false } : ch));
    rerender(<ViewerDashboardPage />);
    expect(mockSetListenChannels).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolvers[1]!({ success: true, message: "ok", listening: [] });
      await Promise.resolve();
    });

    // 舊通知晚到失敗：key 已是較新值，不得還原
    await act(async () => {
      resolvers[0]!(null);
      await Promise.resolve();
    });

    mockChannels = [...mockChannels];
    rerender(<ViewerDashboardPage />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockSetListenChannels).toHaveBeenCalledTimes(2);
  });

  // 無資料錯誤 banner 走 alert 槽位；手動重試中按鈕有
  // aria-disabled 載入回饋且不失焦，再失敗 banner 重掛重播。
  it("手動重試再失敗重掛 banner 播報且按鈕不失焦 (ACT)", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    mockChannels = undefined;
    mockChannelsError = new Error("channels failed");
    let resolveRefetch: ((v: { isError: boolean }) => void) | null = null;
    mockRefetchChannels.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefetch = resolve;
        })
    );
    render(<ViewerDashboardPage />);
    const banner = screen.getByRole("alert");
    const retryButton = screen.getByRole("button", { name: "viewer.retry" });

    await user.click(retryButton);
    expect(retryButton).toHaveAttribute("aria-disabled", "true");
    expect(retryButton).toHaveTextContent("common.loading");
    expect(document.activeElement).toBe(retryButton);

    await act(async () => {
      resolveRefetch?.({ isError: true });
    });
    const newBanner = screen.getByRole("alert");
    expect(newBanner).not.toBe(banner);
    expect(document.activeElement).toBe(retryButton);
    expect(retryButton).toHaveTextContent("viewer.retry");
  });

  // 有資料背景失敗改常駐 role=status polite 播報（不走
  // alert 槽位），文案帶原因。拿掉 notice 設定即紅。
  it("有資料時背景失敗以 status polite 播報不帶 alert (ADC)", () => {
    mockChannels = [];
    mockChannelsError = new Error("channels failed");
    mockFailureReason = mockChannelsError;
    render(<ViewerDashboardPage />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent('viewer.refreshFailed:{"reason":"generic"}');
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // authUnknown 期間 query 失敗不記 retained，登入恢復、
  // 重抓進行中顯示 spinner 而非舊錯誤 banner。拿掉 scope 綁定
  // （user null 也記錄）即紅。
  it("登入恢復時不播 authUnknown 期間的舊錯誤 (ACT)", () => {
    mockAuthUser = null;
    mockAuthUnknown = true;
    mockChannels = undefined;
    mockChannelsError = new Error("channels failed");
    const { container, rerender } = render(<ViewerDashboardPage />);
    expect(screen.getByText("common.authUnknownRetry")).toBeInTheDocument();

    // getMe 成功：AuthContext 先 invalidate 清 error 再 setUser，
    // 此幀 user 有值、query pending 無 error
    mockAuthUser = {
      role: "viewer",
      displayName: "Viewer User",
      twitchUserId: "tv-1",
      viewerId: "viewer-1",
      avatarUrl: "https://example.com/viewer.png",
    };
    mockAuthUnknown = false;
    mockChannelsError = null;
    mockChannelsLoading = true;
    rerender(<ViewerDashboardPage />);
    expect(container.querySelector(".animate-spin")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("generic")).not.toBeInTheDocument();
  });
  // socket setQueryData 清 error（failureReason 不變）後
  // status 文字常駐不卸載；下一輪輪詢同因再失敗內層節點不
  // 重掛不重播。改以 error 判定 notice 即紅（清 error 就消失）。
  it("socket 清 error 後 status 常駐、輪詢同因再失敗不重掛 (ADC)", () => {
    mockChannels = [];
    mockChannelsError = Object.assign(new Error("down"), { status: 500 });
    mockFailureReason = mockChannelsError;
    const { rerender } = render(<ViewerDashboardPage />);
    const status = screen.getByRole("status");
    const banner = status.firstElementChild;
    expect(status).toHaveTextContent('viewer.refreshFailed:{"reason":"serverError"}');

    // socket flushMutations setQueryData：error 清空、failureReason 留存
    mockChannelsError = null;
    rerender(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toBe(status);
    expect(status.firstElementChild).toBe(banner);
    expect(status).toHaveTextContent("serverError");
    // data=[] 空狀態維持 loadFailed＋重試鈕，不翻回未追蹤
    expect(screen.getByText("viewer.loadFailed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "viewer.retry" })).toBeInTheDocument();
    expect(screen.queryByText("viewer.noFollowedChannels")).not.toBeInTheDocument();

    // 輪詢 fetching（fetch 開始清 failureReason）期間維持
    mockFetchStatus = "fetching";
    mockFailureReason = null;
    rerender(<ViewerDashboardPage />);
    expect(status.firstElementChild).toBe(banner);

    // 同因再失敗 idle：文字不變、節點不重掛
    mockFetchStatus = "idle";
    mockChannelsError = Object.assign(new Error("down"), { status: 500 });
    mockFailureReason = mockChannelsError;
    rerender(<ViewerDashboardPage />);
    expect(status.firstElementChild).toBe(banner);
    expect(status).toHaveTextContent("serverError");
  });

  // 首試失敗 retry 未完（fetching、failureReason 已寫、
  // error 未定）不播；paused（離線/隱藏 retry 等待）也不更新
  // 既有 notice。拿掉 idle 條件即紅（paused 時 429 提前換文）。
  it("retry 進行中與 paused 不提前播報或換文 (ADC)", () => {
    mockChannels = [];
    mockFetchStatus = "fetching";
    mockFailureReason = Object.assign(new Error("down"), { status: 500 });
    const { rerender } = render(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();

    // retry 耗盡 idle 才播
    mockFetchStatus = "idle";
    mockChannelsError = mockFailureReason;
    rerender(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toHaveTextContent("serverError");

    // socket 清 error 後下一輪首試 429、retry 等待 paused：
    // notice 維持舊原因，不誤判成功清除也不提前換文
    mockChannelsError = null;
    mockFetchStatus = "paused";
    mockFailureReason = Object.assign(new Error("limited"), { status: 429 });
    rerender(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toHaveTextContent("serverError");
    expect(screen.getByRole("status")).not.toHaveTextContent("rateLimited");

    // 恢復後該輪失敗定案 idle：原因變更換文播一次
    mockFetchStatus = "idle";
    mockChannelsError = mockFailureReason;
    rerender(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toHaveTextContent("rateLimited");
  });

  // fetch 成功（idle 且 failureReason 清空）清除 notice，
  // 之後新失敗再播。拿掉成功清除即紅。
  it("fetch 成功清除 notice、新失敗再播 (ADC)", () => {
    mockChannels = [];
    mockChannelsError = new Error("down");
    mockFailureReason = mockChannelsError;
    const { rerender } = render(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toHaveTextContent("viewer.refreshFailed");

    mockFetchStatus = "fetching";
    mockFailureReason = null;
    rerender(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toHaveTextContent("viewer.refreshFailed");

    mockFetchStatus = "idle";
    mockChannelsError = null;
    rerender(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();

    mockChannelsError = new Error("down again");
    mockFailureReason = mockChannelsError;
    rerender(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toHaveTextContent("viewer.refreshFailed");
  });

  // data=[] 手動重試再失敗，status 內層 banner 重掛重播
  // 且重試鈕不失焦；重試進行中 notice 不先清空。拿掉
  // announceKey 或先清 notice 即紅。
  it("空清單手動重試再失敗重掛 status banner 不失焦 (ADC)", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    mockChannels = [];
    mockChannelsError = new Error("down");
    mockFailureReason = mockChannelsError;
    let resolveRefetch: ((v: { isError: boolean; error?: Error }) => void) | null = null;
    mockRefetchChannels.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefetch = resolve;
        })
    );
    render(<ViewerDashboardPage />);
    const status = screen.getByRole("status");
    const banner = status.firstElementChild;
    const retryButton = screen.getByRole("button", { name: "viewer.retry" });

    await user.click(retryButton);
    expect(retryButton).toHaveAttribute("aria-disabled", "true");
    expect(status.firstElementChild).toBe(banner);
    expect(document.activeElement).toBe(retryButton);

    const nextError = new Error("down again");
    mockChannelsError = nextError;
    mockFailureReason = nextError;
    await act(async () => {
      resolveRefetch?.({ isError: true, error: nextError });
    });
    expect(status.firstElementChild).not.toBe(banner);
    expect(status).toHaveTextContent("viewer.refreshFailed");
    expect(document.activeElement).toBe(retryButton);
  });

  // 首載 paused（離線）顯示等待文案進 status，不顯示
  // 未追蹤/探索連結/0 個頻道；搜尋輸入不改等待優先序；連線
  // 恢復 fetching 不翻 spinner、搜尋框同節點；成功後空狀態。
  // 拿掉 waiting 或 spinner 抑制即紅。
  it("首載 paused 顯示等待文案、恢復不翻 spinner (ADC)", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    mockChannels = undefined;
    mockFetchStatus = "paused";
    const { container, rerender } = render(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toHaveTextContent("viewer.loadWaiting");
    expect(screen.queryByText("viewer.noFollowedChannels")).not.toBeInTheDocument();
    expect(screen.queryByText("viewer.exploreStreamers")).not.toBeInTheDocument();
    expect(screen.queryByText(/viewer\.channelCount/)).not.toBeInTheDocument();

    const searchInput = screen.getByRole("textbox");
    await user.type(searchInput, "abc");
    expect(screen.getByRole("status")).toHaveTextContent("viewer.loadWaiting");
    expect(screen.queryByText("viewer.noChannels")).not.toBeInTheDocument();

    // 連線恢復、fetch 進行中：waiting latch 維持主畫面
    mockFetchStatus = "fetching";
    mockChannelsLoading = true;
    rerender(<ViewerDashboardPage />);
    expect(container.querySelector(".animate-spin")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toBe(searchInput);
    expect(searchInput).toHaveValue("abc");
    expect(screen.getByRole("status")).toHaveTextContent("viewer.loadWaiting");

    // 成功取得空清單：等待清除，搜尋無結果文案接手
    mockFetchStatus = "idle";
    mockChannelsLoading = false;
    mockChannels = [];
    rerender(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(screen.getByText("viewer.noChannels")).toBeInTheDocument();
  });

  // retained error 後離線 paused，alert banner 與重試鈕
  // 保留，status 另顯示等待文案說明重試卡住原因。拿掉
  // waiting 與 error 並存即紅。
  it("retained error 且 paused 時 alert 與等待文案並存 (ADC)", () => {
    mockChannels = undefined;
    mockChannelsError = new Error("down");
    mockFailureReason = mockChannelsError;
    mockFetchStatus = "paused";
    render(<ViewerDashboardPage />);
    expect(screen.getByRole("alert")).toHaveTextContent("generic");
    expect(screen.getByRole("status")).toHaveTextContent("viewer.loadWaiting");
    expect(screen.getByText("viewer.loadFailed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "viewer.retry" })).toBeInTheDocument();
  });

  // 有資料離線 paused（無 error/failureReason）顯示
  // refreshWaiting 進 status，與空狀態並存、不走 alert；
  // fetching 維持同節點，idle 清除，之後正常輪詢 fetching
  // 不再顯示（latch 已清）。拿掉 paused 設定、latch 維持或
  // idle 清除任一即紅。
  it("有資料 paused 顯示 refreshWaiting、恢復清除不殘留 (ADK)", () => {
    mockChannels = [];
    mockFetchStatus = "paused";
    const { rerender } = render(<ViewerDashboardPage />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("viewer.refreshWaiting");
    expect(screen.getByText("viewer.noFollowedChannels")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    const banner = status.firstElementChild;

    // 連線恢復 fetching：latch 維持、同節點不重掛
    mockFetchStatus = "fetching";
    rerender(<ViewerDashboardPage />);
    expect(status.firstElementChild).toBe(banner);
    expect(status).toHaveTextContent("viewer.refreshWaiting");

    // 成功 idle 清除；下一輪正常輪詢 fetching 不誤顯
    mockFetchStatus = "idle";
    rerender(<ViewerDashboardPage />);
    expect(status).toBeEmptyDOMElement();
    mockFetchStatus = "fetching";
    rerender(<ViewerDashboardPage />);
    expect(status).toBeEmptyDOMElement();
  });

  // 有 LIVE 卡片時 stale banner 與清單並存（清單照常
  // 顯示、banner 說明可能不是最新）。
  it("有 LIVE 卡片 paused 時清單與 refreshWaiting 並存 (ADK)", () => {
    mockChannels = [buildChannels()[0]!];
    mockFetchStatus = "paused";
    render(<ViewerDashboardPage />);
    expect(screen.getByRole("status")).toHaveTextContent("viewer.refreshWaiting");
    expect(screen.getByText("Live Alpha")).toBeInTheDocument();
  });

  // 首試失敗 retry paused（failureReason 已寫、notice 未
  // 定案）先顯 refreshWaiting 不提前播 refreshFailed；idle
  // 失敗定案 notice 接手、stale 消失不雙播。拿掉 notice 抑制
  // 或 idle 條件即紅。
  it("retry paused 先顯 stale、失敗定案 notice 接手 (ADK)", () => {
    mockChannels = [];
    mockFetchStatus = "paused";
    mockFailureReason = Object.assign(new Error("down"), { status: 500 });
    const { rerender } = render(<ViewerDashboardPage />);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("viewer.refreshWaiting");
    expect(status).not.toHaveTextContent("viewer.refreshFailed");

    mockFetchStatus = "idle";
    mockChannelsError = mockFailureReason;
    rerender(<ViewerDashboardPage />);
    expect(status).toHaveTextContent("viewer.refreshFailed");
    expect(status).not.toHaveTextContent("viewer.refreshWaiting");
  });

  // 已有 notice 再離線 paused 只顯 notice（已含可能不
  // 是最新），不疊 refreshWaiting 雙播、節點不重掛。拿掉
  // activeNotice 抑制即紅。
  it("已有 notice 再 paused 不疊 refreshWaiting (ADK)", () => {
    mockChannels = [];
    mockChannelsError = Object.assign(new Error("down"), { status: 500 });
    mockFailureReason = mockChannelsError;
    const { rerender } = render(<ViewerDashboardPage />);
    const status = screen.getByRole("status");
    const banner = status.firstElementChild;
    expect(status).toHaveTextContent("viewer.refreshFailed");

    mockFetchStatus = "paused";
    rerender(<ViewerDashboardPage />);
    expect(status.firstElementChild).toBe(banner);
    expect(status).toHaveTextContent("viewer.refreshFailed");
    expect(status).not.toHaveTextContent("viewer.refreshWaiting");
  });
});

function buildChannels() {
  const base = [
    makeChannel({
      id: "live-a",
      channelName: "livealpha",
      displayName: "Live Alpha",
      isLive: true,
      category: "RPG",
      viewerCount: 1200,
      streamStartedAt: "2026-03-12T09:30:00.000Z",
      followedAt: "2026-03-01T00:00:00.000Z",
      totalWatchMinutes: 600,
      messageCount: 10,
      lastWatched: null,
    }),
    makeChannel({
      id: "live-b",
      channelName: "livebeta",
      displayName: "Live Beta",
      isLive: true,
      category: "RPG",
      viewerCount: null,
      streamStartedAt: "2026-03-12T08:30:00.000Z",
      followedAt: "2026-03-02T00:00:00.000Z",
      totalWatchMinutes: 300,
      messageCount: 20,
      lastWatched: "2026-03-11T00:00:00.000Z",
    }),
    makeChannel({
      id: "off-a",
      channelName: "offa",
      displayName: "Offline A",
      isLive: false,
      category: "Just Chatting",
      viewerCount: 0,
      streamStartedAt: null,
      followedAt: "2026-03-03T00:00:00.000Z",
      totalWatchMinutes: 60,
      messageCount: 3,
      lastWatched: "2026-03-10T00:00:00.000Z",
    }),
  ];

  const paged = Array.from({ length: 160 }, (_, index) =>
    makeChannel({
      id: `pager-${index}`,
      channelName: `pager${index}`,
      displayName: `Pager ${index}`,
      isLive: false,
      category: "Just Chatting",
      viewerCount: 0,
      streamStartedAt: null,
      followedAt: `2026-02-${String((index % 9) + 1).padStart(2, "0")}T00:00:00.000Z`,
      totalWatchMinutes: index,
      messageCount: index,
      lastWatched: `2026-03-${String((index % 9) + 1).padStart(2, "0")}T00:00:00.000Z`,
    })
  );

  return [...base, ...paged];
}

function makeChannel(overrides: Partial<MockChannel>): MockChannel {
  return {
    id: "channel-1",
    channelName: "channel1",
    displayName: "Channel 1",
    avatarUrl: "",
    category: "Just Chatting",
    isLive: false,
    viewerCount: 0,
    streamStartedAt: null,
    followedAt: null,
    tags: [],
    lastWatched: null,
    totalWatchMinutes: 0,
    messageCount: 0,
    ...overrides,
  };
}
