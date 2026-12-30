import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import StreamerDashboard from "../page";

const mockPush = jest.fn();
const mockPrefetch = jest.fn();
const mockLogout = jest.fn();
const mockSetQueryData = jest.fn();
const mockInvalidateQueries = jest.fn();
// useQueryClient 須回穩定物件，否則 page bootstrap effect 反覆重跑
const mockQueryClient = {
  setQueryData: mockSetQueryData,
  invalidateQueries: mockInvalidateQueries,
};
const mockWarn = jest.fn();
const mockTogglePreference = jest.fn();

let mockAuthLoading = false;
let mockAuthUnknown = false;
interface DisplayPreferencesProps {
  preferences: Record<string, boolean>;
  onToggle: (key: string) => void;
}

interface SubscriptionChartProps {
  range: string;
  currentDataDays: number;
  minDataDays: number;
}

interface MockAuthUser {
  role: string;
  displayName: string;
  avatarUrl?: string;
  twitchUserId?: string;
  streamerId?: string;
  viewerId?: string;
  channelUrl?: string;
  grantedScopes?: string[] | null;
}

interface MockUiPreferences {
  preferences: Record<string, boolean>;
  togglePreference: jest.Mock;
  isLoaded: boolean;
  visibleCount: number;
}

interface MockChartData {
  data: Array<{ x: number }>;
  isLoading: boolean;
  error: string | null;
  refresh: jest.Mock;
}

interface MockSubscriptionTrend extends MockChartData {
  availableDays?: number;
  currentDataDays: number;
  minDataDays: number;
  isEstimated: boolean;
}

let displayPreferencesProps: DisplayPreferencesProps | null = null;
let subscriptionChartProps: SubscriptionChartProps | null = null;
let mockAuthUser: MockAuthUser | null = null;
let mockUiPreferences: MockUiPreferences;
let mockTimeSeries: MockChartData;
let mockHeatmap: MockChartData;
let mockSubscriptionTrend: MockSubscriptionTrend;
let quickActionsOnManageSettings: (() => void) | null = null;
let streamSettingsEditorProps: { isOpen: boolean; onClose: () => void } | null = null;
let chartEnabledCalls: boolean[] = [];

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, prefetch: mockPrefetch }),
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

jest.mock("next/image", () => ({
  __esModule: true,
  default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
    // eslint-disable-next-line @next/next/no-img-element -- 測試 mock next/image 本體
    <img {...props} alt={props.alt || ""} />
  ),
}));

jest.mock("@/lib/api/auth", () => ({
  isStreamer: (user: { role?: string }) => user?.role === "streamer",
}));

jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => ({
    logout: mockLogout,
    loading: mockAuthLoading,
    user: mockAuthUser,
    authUnknown: mockAuthUnknown,
  }),
}));

jest.mock("@tanstack/react-query", () => ({
  ...jest.requireActual("@tanstack/react-query"),
  useQueryClient: () => mockQueryClient,
}));

jest.mock("@/features/streamer-dashboard/hooks/useUiPreferences", () => ({
  useUiPreferences: () => mockUiPreferences,
}));

jest.mock("@/features/streamer-dashboard/hooks/useChartData", () => ({
  useTimeSeriesData: (_range: unknown, _granularity: unknown, enabled: boolean) => {
    chartEnabledCalls.push(enabled);
    return mockTimeSeries;
  },
  useHeatmapData: () => mockHeatmap,
  useSubscriptionTrendData: () => mockSubscriptionTrend,
  streamerDashboardKeys: {
    summary: (range: string) => ["streamer", "summary", range],
    timeSeries: (range: string, granularity: string) => [
      "streamer",
      "time-series",
      range,
      granularity,
    ],
    heatmap: (range: string) => ["streamer", "heatmap", range],
    subscriptionTrend: (range: string) => ["streamer", "subscription-trend", range],
  },
}));

jest.mock("@/lib/logger", () => ({
  authLogger: { warn: (...args: unknown[]) => mockWarn(...args) },
}));

jest.mock("@/components", () => ({
  DashboardHeader: () => <div data-testid="streamer-header-stub" />,
}));

jest.mock("@/features/streamer-dashboard/components/StreamSummaryCards", () => ({
  StreamSummaryCards: ({
    selectedRange,
    onRangeChange,
    enabled,
  }: {
    selectedRange: string;
    onRangeChange: (range: string) => void;
    enabled: boolean;
  }) => (
    <div data-testid="summary-cards">
      <span>{selectedRange}</span>
      <span>{enabled ? "summary-enabled" : "summary-disabled"}</span>
      <button type="button" onClick={() => onRangeChange("7d")}>
        range-7d
      </button>
    </div>
  ),
}));

jest.mock("@/features/streamer-dashboard/components/DisplayPreferences", () => ({
  DisplayPreferences: (props: DisplayPreferencesProps) => {
    displayPreferencesProps = props;
    return (
      <button type="button" onClick={() => props.onToggle("showSummaryCards")}>
        toggle-pref
      </button>
    );
  },
}));

jest.mock("@/features/streamer-dashboard/components/QuickActionsPanel", () => ({
  QuickActionsPanel: ({ onManageSettings }: { onManageSettings: () => void }) => {
    quickActionsOnManageSettings = onManageSettings;
    return (
      <button type="button" onClick={onManageSettings}>
        manage-settings
      </button>
    );
  },
}));

jest.mock("@/features/streamer-dashboard/components/StreamSettingsEditor", () => ({
  StreamSettingsEditor: (props: { isOpen: boolean; onClose: () => void }) => {
    streamSettingsEditorProps = props;
    return props.isOpen ? (
      <button type="button" onClick={props.onClose}>
        close-settings
      </button>
    ) : (
      <div data-testid="settings-closed" />
    );
  },
}));

jest.mock("@/features/streamer-dashboard/charts/ChartStates", () => ({
  ChartLoading: ({ message }: { message: string }) => <div>{message}</div>,
  ChartError: ({ error, onRetry }: { error: string; onRetry: () => void }) => (
    <button type="button" onClick={onRetry}>
      {error}
    </button>
  ),
  ChartEmpty: ({ title }: { title: string }) => <div>{title}</div>,
  ChartDataLimitedBanner: ({ currentDays, minDays }: { currentDays: number; minDays: number }) => (
    <div>{`limited:${currentDays}/${minDays}`}</div>
  ),
}));

jest.mock("@/features/streamer-dashboard/charts/TimeSeriesChart", () => ({
  TimeSeriesChart: ({ granularity }: { granularity: string }) => (
    <div>{`timeseries:${granularity}`}</div>
  ),
}));
jest.mock("@/features/streamer-dashboard/charts/HeatmapChart", () => ({
  HeatmapChart: ({ range }: { range: string }) => <div>{`heatmap:${range}`}</div>,
}));
jest.mock("@/features/streamer-dashboard/charts/SubscriptionTrendChart", () => ({
  SubscriptionTrendChart: (props: SubscriptionChartProps) => {
    subscriptionChartProps = props;
    return <div>{`subs:${props.range}`}</div>;
  },
}));
jest.mock("@/features/streamer-dashboard/charts/GameStatsChart", () => ({
  GameStatsChart: ({ range }: { range: string }) => <div>{`games:${range}`}</div>,
}));

describe("StreamerDashboardPage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockAuthLoading = false;
    mockAuthUnknown = false;
    chartEnabledCalls = [];
    displayPreferencesProps = null;
    subscriptionChartProps = null;
    mockAuthUser = {
      role: "streamer",
      displayName: "Test Streamer",
      avatarUrl: "https://example.com/streamer.png",
      twitchUserId: "123",
      streamerId: "abc",
      channelUrl: "https://twitch.tv/test",
    };
    mockUiPreferences = {
      preferences: {
        showSummaryCards: true,
        showTimeSeriesChart: true,
        showHeatmapChart: true,
        showSubscriptionChart: true,
        showGameStatsChart: true,
      },
      togglePreference: mockTogglePreference,
      isLoaded: true,
      visibleCount: 5,
    };
    mockTimeSeries = { data: [{ x: 1 }], isLoading: false, error: null, refresh: jest.fn() };
    mockHeatmap = {
      data: [{ x: 1 }],
      isLoading: false,
      error: null,
      refresh: jest.fn(),
    };
    mockSubscriptionTrend = {
      data: [{ x: 1 }],
      isLoading: false,
      error: null,
      refresh: jest.fn(),
      // 兩個天數刻意不同，圖表拿錯欄位會紅
      availableDays: 30,
      currentDataDays: 120,
      minDataDays: 7,
      isEstimated: false,
    };
    quickActionsOnManageSettings = null;
    streamSettingsEditorProps = null;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        summary: {
          range: "30d",
          totalStreamHours: 5,
          totalStreamSessions: 2,
          avgStreamDurationMinutes: 150,
          isEstimated: false,
        },
        timeSeries: {
          range: "30d",
          granularity: "day",
          data: [{ date: "2026-03-01", totalHours: 1, sessionCount: 1 }],
        },
        heatmap: { range: "30d", data: [{ dayOfWeek: 1, hour: 1, value: 1 }] },
        subscriptionTrend: {
          range: "30d",
          data: [{ date: "2026-03-01", subsTotal: 1, subsDelta: 0 }],
          hasExactData: false,
          isEstimated: false,
          estimateSource: "daily_snapshot",
          minDataDays: 7,
          currentDataDays: 7,
          availableDays: 7,
        },
      }),
    }) as jest.Mock;
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it("renders auth loading spinner", () => {
    mockAuthLoading = true;
    render(<StreamerDashboard />);
    expect(document.querySelector(".animate-spin")).toBeTruthy();
    // 載入分支也要有唯一 main 地標
    expect(screen.getByRole("main")).toContainElement(
      document.querySelector(".animate-spin") as HTMLElement
    );
  });

  it("redirects missing users and role-mismatch users", () => {
    const { rerender } = render(<StreamerDashboard />);

    mockAuthUser = null;
    rerender(<StreamerDashboard />);
    act(() => {
      jest.runAllTimers();
    });
    expect(screen.getByText("dashboardLoadFailed")).toBeInTheDocument();
    // 裸 red-400 淺底約 2.5:1
    expect(screen.getByText("dashboardLoadFailed")).toHaveClass(
      "text-red-700",
      "dark:text-red-300"
    );
    expect(screen.getByText("dashboardLoadFailed")).not.toHaveClass("dark:text-red-400");
    expect(screen.getByText("dashboardLoadFailed")).not.toHaveClass("text-red-400");
    // 錯誤分支唯一 main 且含真內容
    expect(screen.getByRole("main")).toContainElement(screen.getByText("dashboardLoadFailed"));
    expect(mockPush).toHaveBeenCalledWith("/");

    mockAuthUser = { role: "viewer", viewerId: "viewer-1", displayName: "Viewer" };
    rerender(<StreamerDashboard />);
    act(() => {
      jest.runAllTimers();
    });
    expect(screen.getByText("dashboardNotStreamer")).toBeInTheDocument();
    expect(mockWarn).toHaveBeenCalled();
  });

  // 整頁錯誤走 alert 槽位播報（role 在內層 div、main 地標
  // 保留）；主動登出（gate 已有 user）不誤播載入失敗
  it("announces the full-page error only when no streamer identity was obtained", async () => {
    mockAuthUser = null;
    const { unmount } = render(<StreamerDashboard />);
    expect(screen.getByRole("alert")).toHaveTextContent("dashboardLoadFailed");
    expect(screen.getByRole("main")).toContainElement(screen.getByRole("alert"));
    unmount();

    mockAuthUser = {
      role: "streamer",
      displayName: "Test Streamer",
      avatarUrl: "https://example.com/streamer.png",
      twitchUserId: "123",
      streamerId: "abc",
      channelUrl: "https://twitch.tv/test",
    };
    const { rerender } = render(<StreamerDashboard />);
    await waitFor(() => {
      expect(screen.getByTestId("streamer-header-stub")).toBeInTheDocument();
    });
    // 登出：authUser 清空、gate user 保留，錯誤畫面短暫出現不播報
    mockAuthUser = null;
    rerender(<StreamerDashboard />);
    expect(screen.getByText("dashboardLoadFailed")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // 已登入者開首頁會被導回儀表板，授權失效後入口只在這一頁
  it.each([
    ["沒有可用 token 時顯示重新授權入口", [], 1],
    ["授權未知時不提示", null, 0],
  ])("%s", async (_name, grantedScopes, buttonCount) => {
    mockAuthUser = { ...mockAuthUser!, grantedScopes };
    render(<StreamerDashboard />);

    await waitFor(() => {
      expect(screen.getByTestId("streamer-header-stub")).toBeInTheDocument();
    });
    expect(screen.queryAllByRole("button", { name: "reauthorizeButton" })).toHaveLength(
      buttonCount
    );
  });

  it("shows spinner when UI preferences are not loaded", async () => {
    mockUiPreferences.isLoaded = false;
    render(<StreamerDashboard />);
    await waitFor(() => {
      expect(document.querySelector(".animate-spin")).toBeTruthy();
    });
    // 偏好未載入分支唯一 main
    expect(screen.getByRole("main")).toContainElement(
      document.querySelector(".animate-spin") as HTMLElement
    );
  });

  it("renders the happy path, handles bootstrap success, granularity changes, logout, and settings dialog", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    render(<StreamerDashboard />);

    await waitFor(() => {
      expect(screen.getByTestId("streamer-header-stub")).toBeInTheDocument();
    });
    // 主畫面唯一 main 含標題，header 與設定 modal 在 main 外
    const main = screen.getByRole("main");
    expect(main).toContainElement(screen.getByTestId("dashboard-title"));
    expect(main).not.toContainElement(screen.getByTestId("streamer-header-stub"));
    // 編輯器懶載入且首次開啟才掛載，未開啟前不在 DOM
    expect(screen.queryByTestId("settings-closed")).not.toBeInTheDocument();

    // bootstrap 成功以 setQueryData 預填（含 summary），不 invalidate
    expect(mockSetQueryData).toHaveBeenCalledWith(
      ["streamer", "time-series", "30d", "day"],
      [{ date: "2026-03-01", totalHours: 1, sessionCount: 1 }]
    );
    expect(mockSetQueryData).toHaveBeenCalledWith(["streamer", "summary", "30d"], {
      range: "30d",
      totalStreamHours: 5,
      totalStreamSessions: 2,
      avgStreamDurationMinutes: 150,
      isEstimated: false,
    });
    expect(mockSetQueryData).toHaveBeenCalledWith(["streamer", "heatmap", "30d"], {
      range: "30d",
      data: [{ dayOfWeek: 1, hour: 1, value: 1 }],
    });
    expect(mockSetQueryData).toHaveBeenCalledWith(["streamer", "subscription-trend", "30d"], {
      range: "30d",
      data: [{ date: "2026-03-01", subsTotal: 1, subsDelta: 0 }],
      hasExactData: false,
      isEstimated: false,
      estimateSource: "daily_snapshot",
      minDataDays: 7,
      currentDataDays: 7,
      availableDays: 7,
    });
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByText("summary-enabled")).toBeInTheDocument();
    });
    expect(screen.getByTestId("summary-cards")).toBeInTheDocument();
    expect(screen.getByText("timeseries:day")).toBeInTheDocument();
    expect(screen.getByText("heatmap:30d")).toBeInTheDocument();
    expect(screen.getByText("subs:30d")).toBeInTheDocument();
    expect(subscriptionChartProps!.currentDataDays).toBe(30);
    expect(screen.getByText("games:30d")).toBeInTheDocument();
    expect(screen.getByText("accountInfo")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "https://twitch.tv/test" })).toHaveAttribute(
      "href",
      "https://twitch.tv/test"
    );

    // 特徵：帳號資訊標籤與值同列配對、avatar 與 welcome 名稱
    expect(screen.getByText("displayName").parentElement).toHaveTextContent("Test Streamer");
    expect(screen.getByText("twitchId").parentElement).toHaveTextContent("123");
    expect(screen.getByText("systemId").parentElement).toHaveTextContent("abc");
    expect(screen.getByText("channelLink").parentElement).toHaveTextContent(
      "https://twitch.tv/test"
    );
    expect(screen.getByTestId("user-avatar")).toHaveAttribute(
      "src",
      "https://example.com/streamer.png"
    );
    expect(screen.getByTestId("user-avatar")).toHaveAttribute("alt", "Profile");
    expect(screen.getByText('welcome:{"name":"Test Streamer"}')).toBeInTheDocument();
    // 特徵：DisplayPreferences 收到 uiPrefs、toggle 傳遞（compact prop 已刪）
    expect(displayPreferencesProps!.preferences).toEqual({
      showSummaryCards: true,
      showTimeSeriesChart: true,
      showHeatmapChart: true,
      showSubscriptionChart: true,
      showGameStatsChart: true,
    });
    await user.click(screen.getByRole("button", { name: "toggle-pref" }));
    expect(mockTogglePreference).toHaveBeenCalledWith("showSummaryCards");

    fireEvent.change(screen.getByTestId("chart-granularity-select"), { target: { value: "week" } });
    expect(screen.getByText("timeseries:week")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "range-7d" }));
    expect(screen.getByText("games:7d")).toBeInTheDocument();

    // 登出鈕裸 red-300 疊 red-500/20 淺色約 1.4:1，比照 ViewerUserHeader；
    // hover 淺 4.43/深 base 3.95、hover 3.68，改 hover:text-red-800
    // 與 dark:text-red-200（淺 hover 5.78、深 5.23/4.88）
    expect(screen.getByTestId("logout-button")).toHaveClass(
      "bg-red-100",
      "text-red-700",
      "hover:text-red-800",
      "dark:bg-red-500/20",
      "dark:text-red-200"
    );
    expect(screen.getByTestId("logout-button")).not.toHaveClass("text-red-300");
    await user.click(screen.getByTestId("logout-button"));
    expect(mockLogout).toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "manage-settings" }));
    // 編輯器懶載入，首次開啟等 chunk 到達才掛載
    const closeSettings = await screen.findByRole("button", { name: "close-settings" });
    expect(streamSettingsEditorProps?.isOpen).toBe(true);
    await user.click(closeSettings);
    expect(streamSettingsEditorProps?.isOpen).toBe(false);
    // 特徵：bootstrap 只抓一次（effect 依賴不含 chartRange 等）
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("covers bootstrap failure and chart state branches", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 500 });
    mockTimeSeries = { data: [], isLoading: true, error: null, refresh: jest.fn() };
    mockHeatmap = {
      data: [],
      isLoading: false,
      error: "heatmap-error",
      refresh: jest.fn(),
    };
    mockSubscriptionTrend = {
      data: [],
      isLoading: false,
      error: null,
      refresh: jest.fn(),
      currentDataDays: 3,
      minDataDays: 7,
      isEstimated: true,
    };

    const { rerender } = render(<StreamerDashboard />);

    await waitFor(() => {
      expect(mockWarn).toHaveBeenCalled();
      // bootstrap 失敗降級，invalidate 讓各 query 自行重抓
      expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["streamer"] });
    });
    expect(screen.getAllByText("loadingCharts").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "heatmap-error" })).toBeInTheDocument();
    expect(screen.getByText("limited:3/7")).toBeInTheDocument();
    expect(screen.getByText("noSubData")).toBeInTheDocument();

    mockTimeSeries = { data: [], isLoading: false, error: "time-error", refresh: jest.fn() };
    mockHeatmap = { data: [], isLoading: false, error: null, refresh: jest.fn() };
    mockSubscriptionTrend = {
      data: [{ x: 1 }],
      isLoading: false,
      error: "sub-error",
      refresh: jest.fn(),
      currentDataDays: 10,
      minDataDays: 7,
      isEstimated: false,
    };
    rerender(<StreamerDashboard />);

    expect(screen.getByRole("button", { name: "time-error" })).toBeInTheDocument();
    expect(screen.getByText("noTimeData")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "sub-error" })).toBeInTheDocument();
  });

  it("shows allHidden when no sections are visible and no avatar fallback name is used", async () => {
    mockAuthUser = {
      role: "streamer",
      displayName: "",
      avatarUrl: "",
      twitchUserId: "123",
      streamerId: "abc",
      channelUrl: "https://twitch.tv/test",
    };
    mockUiPreferences.preferences = {
      showSummaryCards: false,
      showTimeSeriesChart: false,
      showHeatmapChart: false,
      showSubscriptionChart: false,
      showGameStatsChart: false,
    };
    mockUiPreferences.visibleCount = 0;

    render(<StreamerDashboard />);
    await waitFor(() => {
      expect(screen.getByText("allHidden")).toBeInTheDocument();
      expect(screen.getByText("allHidden")).toHaveClass("dark:text-purple-200");
      expect(screen.getByText("allHidden")).not.toHaveClass("dark:text-purple-300/70");
    });
    expect(screen.getByText('welcome:{"name":"Streamer"}')).toBeInTheDocument();
    expect(screen.queryByTestId("user-avatar")).not.toBeInTheDocument();
  });

  // 斷言區塊容器而非圖表文字：圖表是懶載入，chunk 未到時文字本來就不在，
  // 隱藏失效也測不出來。先確認開啟時容器在，testid 改名才不會變恆真。
  it("hides only the game stats section when its preference is off", async () => {
    const { rerender } = render(<StreamerDashboard />);
    await waitFor(() => {
      expect(screen.getByText("summary-enabled")).toBeInTheDocument();
    });
    expect(screen.getByTestId("game-stats-section")).toBeInTheDocument();

    mockUiPreferences = {
      ...mockUiPreferences,
      preferences: { ...mockUiPreferences.preferences, showGameStatsChart: false },
      visibleCount: 4,
    };
    rerender(<StreamerDashboard />);

    expect(screen.queryByTestId("game-stats-section")).not.toBeInTheDocument();
    expect(screen.getByTestId("summary-section")).toBeInTheDocument();
    expect(screen.getByTestId("timeseries-section")).toBeInTheDocument();
    expect(screen.getByTestId("heatmap-section")).toBeInTheDocument();
    expect(screen.getByTestId("subscription-section")).toBeInTheDocument();
    expect(screen.queryByText("allHidden")).not.toBeInTheDocument();
  });

  it("covers bootstrap null summary and remaining chart states", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        summary: null,
        timeSeries: { range: "30d", granularity: "day", data: [] },
        heatmap: { range: "30d", data: [{ dayOfWeek: 1, hour: 1, value: 1 }] },
        subscriptionTrend: {
          range: "30d",
          data: [{ date: "2026-03-01", subsTotal: 1, subsDelta: 0 }],
          hasExactData: false,
          isEstimated: false,
          estimateSource: "daily_snapshot",
          minDataDays: 7,
          currentDataDays: 7,
          availableDays: 7,
        },
      }),
    });
    mockTimeSeries = { data: [], isLoading: false, error: null, refresh: jest.fn() };
    mockHeatmap = { data: [], isLoading: true, error: null, refresh: jest.fn() };
    mockSubscriptionTrend = {
      data: [],
      isLoading: true,
      error: null,
      refresh: jest.fn(),
      currentDataDays: 0,
      minDataDays: 7,
      isEstimated: false,
    };

    render(<StreamerDashboard />);

    await waitFor(() => {
      expect(screen.getByText("summary-enabled")).toBeInTheDocument();
      // summary 為 null 時不預填，summary query 啟用後自行抓取
      expect(mockSetQueryData).not.toHaveBeenCalledWith(
        ["streamer", "summary", "30d"],
        expect.anything()
      );
      // 正向斷言其餘三段有寫入、未走降級 invalidate，
      // 避免守衛擋下時假綠（null summary 等同缺席、不是驗證失敗）。
      expect(mockSetQueryData).toHaveBeenCalledWith(["streamer", "heatmap", "30d"], {
        range: "30d",
        data: [{ dayOfWeek: 1, hour: 1, value: 1 }],
      });
      expect(mockSetQueryData).toHaveBeenCalledWith(["streamer", "subscription-trend", "30d"], {
        range: "30d",
        data: [{ date: "2026-03-01", subsTotal: 1, subsDelta: 0 }],
        hasExactData: false,
        isEstimated: false,
        estimateSource: "daily_snapshot",
        minDataDays: 7,
        currentDataDays: 7,
        availableDays: 7,
      });
      expect(mockInvalidateQueries).not.toHaveBeenCalled();
    });

    // bootstrap 完成前圖表顯示 loading，等完成後才出現空狀態
    await waitFor(() => {
      expect(screen.getByText("noStreamData")).toBeInTheDocument();
    });
    expect(screen.getAllByText("loadingCharts").length).toBeGreaterThan(1);
  });

  // 任一段形狀錯誤整批不寫快取、走降級 invalidate
  it("does not write cache when a bootstrap section fails validation", async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        summary: {
          range: "30d",
          totalStreamHours: 5,
          totalStreamSessions: 2,
          avgStreamDurationMinutes: 150,
          isEstimated: false,
        },
        timeSeries: {
          range: "30d",
          granularity: "day",
          data: [{ date: "2026-03-01", totalHours: "bad", sessionCount: 1 }],
        },
        heatmap: { range: "30d", data: [{ dayOfWeek: 1, hour: 1, value: 1 }] },
        subscriptionTrend: {
          range: "30d",
          data: [{ date: "2026-03-01", subsTotal: 1, subsDelta: 0 }],
        },
      }),
    });

    render(<StreamerDashboard />);

    await waitFor(() => {
      expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["streamer"] });
    });
    expect(mockSetQueryData).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalledWith("Dashboard bootstrap failed", expect.anything());
  });

  // bootstrap 卡住時要逾時並走降級（各圖表 query 自行重抓）
  it("aborts a hanging bootstrap after the timeout and falls back to per-chart fetching", async () => {
    let bootstrapSignal: AbortSignal | undefined;
    (global.fetch as jest.Mock).mockImplementationOnce(
      (_url: string, init: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          bootstrapSignal = init.signal;
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        })
    );

    render(<StreamerDashboard />);
    await waitFor(() => expect(bootstrapSignal).toBeDefined());
    expect(mockInvalidateQueries).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(15_000);
    });

    await waitFor(() => {
      expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ["streamer"] });
    });
    expect(mockWarn).toHaveBeenCalledWith("Dashboard bootstrap failed", expect.anything());
  });

  it("stops bootstrap state updates after unmount", async () => {
    let resolveBootstrap: ((value: unknown) => void) | undefined;
    (global.fetch as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBootstrap = resolve;
        })
    );

    const { unmount } = render(<StreamerDashboard />);
    unmount();

    await act(async () => {
      resolveBootstrap?.({
        ok: true,
        json: async () => ({
          summary: {
            range: "30d",
            totalStreamHours: 5,
            totalStreamSessions: 2,
            avgStreamDurationMinutes: 150,
            isEstimated: false,
          },
          timeSeries: {
            range: "30d",
            granularity: "day",
            data: [{ date: "2026-03-01", totalHours: 1, sessionCount: 1 }],
          },
          heatmap: { range: "30d", data: [{ dayOfWeek: 1, hour: 1, value: 1 }] },
          subscriptionTrend: {
            range: "30d",
            data: [{ date: "2026-03-01", subsTotal: 1, subsDelta: 0 }],
            hasExactData: false,
            isEstimated: false,
            estimateSource: "daily_snapshot",
            minDataDays: 7,
            currentDataDays: 7,
            availableDays: 7,
          },
        }),
      });
      await Promise.resolve();
    });

    expect(mockSetQueryData).not.toHaveBeenCalledWith(
      ["streamer", "time-series", "30d", "day"],
      expect.anything()
    );
  });

  it("skips bootstrap failure recovery when the component is already unmounted", async () => {
    let rejectBootstrap: ((reason?: unknown) => void) | undefined;
    (global.fetch as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectBootstrap = reject;
        })
    );

    const { unmount } = render(<StreamerDashboard />);
    unmount();

    await act(async () => {
      rejectBootstrap?.(new Error("bootstrap failed after unmount"));
      await Promise.resolve();
    });

    expect(mockWarn).toHaveBeenCalled();
    expect(mockInvalidateQueries).not.toHaveBeenCalled();
  });

  // 特徵：authUnknown 時不導頁、不顯示錯誤、維持載入；
  // 比照 wrapper/settings/footprint 顯示重試文案而非無字 spinner
  it("does not redirect or show an error while auth is unknown", async () => {
    mockAuthUser = null;
    mockAuthUnknown = true;
    const { rerender } = render(<StreamerDashboard />);
    act(() => {
      jest.runAllTimers();
    });
    expect(mockPush).not.toHaveBeenCalled();
    expect(screen.queryByText("dashboardLoadFailed")).not.toBeInTheDocument();
    expect(screen.getByText("authUnknownRetry")).toBeInTheDocument();
    expect(document.querySelector(".animate-spin")).toBeFalsy();
    // authUnknown 解析成 streamer 後內容出現
    mockAuthUnknown = false;
    mockAuthUser = {
      role: "streamer",
      displayName: "Test Streamer",
      avatarUrl: "https://example.com/streamer.png",
      twitchUserId: "123",
      streamerId: "abc",
      channelUrl: "https://twitch.tv/test",
    };
    rerender(<StreamerDashboard />);
    await waitFor(() => {
      expect(screen.getByTestId("streamer-header-stub")).toBeInTheDocument();
    });
  });

  // gate 轉錯誤（登出）後圖表 query 停用，比照 revenue/videos
  // 內容卸載停抓；gate user 不清（alert 判斷不受影響）
  it("disables chart queries after logout flips the gate to error", async () => {
    const { rerender } = render(<StreamerDashboard />);
    await waitFor(() => {
      expect(screen.getByText("summary-enabled")).toBeInTheDocument();
    });
    expect(chartEnabledCalls).toContain(true);
    mockAuthUser = null;
    rerender(<StreamerDashboard />);
    expect(screen.getByText("dashboardLoadFailed")).toBeInTheDocument();
    expect(chartEnabledCalls[chartEnabledCalls.length - 1]).toBe(false);
  });

  // bootstrap 途中登出，bootstrap 之後才 resolve 不得寫快取、
  // 圖表不得在錯誤畫面下首次啟用
  it("does not seed cache or enable charts when logout happens mid-bootstrap", async () => {
    let resolveBootstrap: ((value: unknown) => void) | undefined;
    (global.fetch as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBootstrap = resolve;
        })
    );
    const { rerender } = render(<StreamerDashboard />);
    mockAuthUser = null;
    rerender(<StreamerDashboard />);
    await act(async () => {
      resolveBootstrap?.({
        ok: true,
        json: async () => ({
          summary: { streamCount: 1 },
          timeSeries: { data: [] },
          heatmap: [],
          subscriptionTrend: [],
        }),
      });
      await Promise.resolve();
    });
    expect(mockSetQueryData).not.toHaveBeenCalled();
    expect(chartEnabledCalls).not.toContain(true);
  });

  // 特徵：bootstrap 未完成且圖表無資料時顯示 loading，完成後才顯示空狀態
  it("shows chart loading until bootstrap settles, then empty states", async () => {
    let resolveBootstrap: ((value: unknown) => void) | undefined;
    (global.fetch as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBootstrap = resolve;
        })
    );
    // 時序已有快取資料：bootstrap 未完成也不得閃 loading
    mockTimeSeries = { data: [{ x: 1 }], isLoading: false, error: null, refresh: jest.fn() };
    mockHeatmap = { data: [], isLoading: false, error: null, refresh: jest.fn() };
    mockSubscriptionTrend = {
      data: [],
      isLoading: false,
      error: null,
      refresh: jest.fn(),
      currentDataDays: 30,
      minDataDays: 7,
      isEstimated: false,
    };

    render(<StreamerDashboard />);
    await waitFor(() => {
      expect(screen.getByTestId("streamer-header-stub")).toBeInTheDocument();
    });
    expect(screen.getAllByText("loadingCharts")).toHaveLength(2);
    expect(screen.getByText("timeseries:day")).toBeInTheDocument();
    expect(screen.queryByText("noStreamData")).not.toBeInTheDocument();
    expect(screen.getByText("summary-disabled")).toBeInTheDocument();

    await act(async () => {
      resolveBootstrap?.({
        ok: true,
        json: async () => ({
          summary: { streamCount: 1 },
          timeSeries: { data: [] },
          heatmap: [],
          subscriptionTrend: [],
        }),
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByText("noTimeData")).toBeInTheDocument();
    });
    expect(screen.getByText("noSubData")).toBeInTheDocument();
    expect(screen.queryByText("loadingCharts")).not.toBeInTheDocument();
    expect(screen.getByText("summary-enabled")).toBeInTheDocument();
  });

  // 特徵：limited banner 只在 0 < current < min 時顯示
  it("shows the data-limited banner only between zero and the minimum", async () => {
    mockSubscriptionTrend = { ...mockSubscriptionTrend, currentDataDays: 7, minDataDays: 7 };
    const { rerender } = render(<StreamerDashboard />);
    await waitFor(() => {
      expect(screen.getByText("subs:30d")).toBeInTheDocument();
    });
    expect(screen.queryByText("limited:7/7")).not.toBeInTheDocument();

    mockSubscriptionTrend = { ...mockSubscriptionTrend, currentDataDays: 0 };
    rerender(<StreamerDashboard />);
    expect(screen.queryByText("limited:0/7")).not.toBeInTheDocument();

    mockSubscriptionTrend = { ...mockSubscriptionTrend, currentDataDays: 6 };
    rerender(<StreamerDashboard />);
    expect(screen.getByText("limited:6/7")).toBeInTheDocument();
  });

  // 漏一天快照時期間內只有 6 天，但已累積數月，不得提示資料收集中；
  // 圖表徽章標的是圖上有幾天，仍用期間內天數
  it("judges data sufficiency by accumulated days, not days in the selected range", async () => {
    mockSubscriptionTrend = { ...mockSubscriptionTrend, availableDays: 6, currentDataDays: 120 };
    render(<StreamerDashboard />);
    await waitFor(() => {
      expect(screen.getByText("subs:30d")).toBeInTheDocument();
    });
    expect(screen.queryByText(/^limited:/)).not.toBeInTheDocument();
    expect(subscriptionChartProps!.currentDataDays).toBe(6);
  });

  // 特徵：圖表 error 的 retry 點擊呼叫各自的 refresh
  it("wires chart error retry buttons to each query refresh", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    const timeRefresh = jest.fn();
    const heatRefresh = jest.fn();
    const subRefresh = jest.fn();
    mockTimeSeries = { data: [], isLoading: false, error: "time-error", refresh: timeRefresh };
    mockHeatmap = {
      data: [],
      isLoading: false,
      error: "heatmap-error",
      refresh: heatRefresh,
    };
    mockSubscriptionTrend = {
      data: [],
      isLoading: false,
      error: "sub-error",
      refresh: subRefresh,
      currentDataDays: 30,
      minDataDays: 7,
      isEstimated: false,
    };

    render(<StreamerDashboard />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "time-error" })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "time-error" }));
    expect(timeRefresh).toHaveBeenCalledTimes(1);
    expect(heatRefresh).not.toHaveBeenCalled();
    expect(subRefresh).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "heatmap-error" }));
    expect(heatRefresh).toHaveBeenCalledTimes(1);
    expect(subRefresh).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "sub-error" }));
    expect(subRefresh).toHaveBeenCalledTimes(1);
  });

  // 特徵：granularity 狀態在頁面，隱藏再顯示時序區塊不重置
  it("keeps granularity when the time series section is hidden and shown again", async () => {
    const { rerender } = render(<StreamerDashboard />);
    await waitFor(() => {
      expect(screen.getByTestId("chart-granularity-select")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByTestId("chart-granularity-select"), { target: { value: "week" } });
    expect(screen.getByText("timeseries:week")).toBeInTheDocument();

    mockUiPreferences.preferences = {
      ...mockUiPreferences.preferences,
      showTimeSeriesChart: false,
    };
    rerender(<StreamerDashboard />);
    expect(screen.queryByTestId("timeseries-section")).not.toBeInTheDocument();

    mockUiPreferences.preferences = { ...mockUiPreferences.preferences, showTimeSeriesChart: true };
    rerender(<StreamerDashboard />);
    expect(screen.getByTestId("chart-granularity-select")).toHaveValue("week");
    expect(screen.getByText("timeseries:week")).toBeInTheDocument();
  });

  it("logs null userId when role mismatch user lacks viewerId", async () => {
    mockAuthUser = { role: "viewer", displayName: "Viewer Without Id" };

    render(<StreamerDashboard />);

    act(() => {
      jest.runAllTimers();
    });

    await waitFor(() => {
      expect(mockWarn).toHaveBeenCalledWith("Dashboard role mismatch", { userId: null });
    });
    // 特徵：角色不符也要導回首頁（不能只靠前一案的 push 斷言）
    expect(mockPush).toHaveBeenCalledWith("/");
  });
});
