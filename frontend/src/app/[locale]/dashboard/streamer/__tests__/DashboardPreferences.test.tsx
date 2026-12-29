import { render, screen, waitFor } from "@testing-library/react";
import React from "react";

const mockPush = jest.fn();
const mockPrefetch = jest.fn();
const mockRouter = { push: mockPush, prefetch: mockPrefetch };

const mockLogout = jest.fn();
const mockAuthUser = {
  displayName: "Test Streamer",
  avatarUrl: "",
  twitchUserId: "123",
  streamerId: "abc",
  channelUrl: "https://twitch.tv/test",
  role: "streamer" as const,
};

jest.mock("next/navigation", () => ({
  useRouter: () => mockRouter,
  usePathname: () => "/en/dashboard/streamer",
  useParams: () => ({ locale: "en" }),
}));

jest.mock("@/lib/api/auth", () => ({
  getMe: jest.fn().mockResolvedValue({
    displayName: "Test Streamer",
    avatarUrl: "",
    twitchUserId: "123",
    streamerId: "abc",
    channelUrl: "https://twitch.tv/test",
    role: "streamer",
  }),
  isStreamer: (user: { role?: string }) => user?.role === "streamer",
}));

jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => ({
    logout: mockLogout,
    loading: false,
    user: mockAuthUser,
  }),
}));

const mockQueryClient = { setQueryData: jest.fn(), invalidateQueries: jest.fn() };
jest.mock("@tanstack/react-query", () => ({
  ...jest.requireActual("@tanstack/react-query"),
  useQueryClient: () => mockQueryClient,
}));

// StreamSettingsEditor 改 useQuery 後需要 QueryClientProvider；本測試
// 主題是儀表板區間/偏好，編輯器 mock 掉（比照 StreamerDashboardPage.test）。
jest.mock("@/features/streamer-dashboard/components/StreamSettingsEditor", () => ({
  StreamSettingsEditor: () => null,
}));

jest.mock("@/features/streamer-dashboard/hooks/useChartData", () => ({
  useTimeSeriesData: () => ({ data: [], isLoading: false, error: null, refresh: jest.fn() }),
  useHeatmapData: () => ({
    data: [],
    isLoading: false,
    error: null,
    refresh: jest.fn(),
  }),
  useSubscriptionTrendData: () => ({
    data: [],
    isLoading: false,
    error: null,
    refresh: jest.fn(),
    currentDataDays: 0,
    minDataDays: 7,
    isEstimated: false,
  }),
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

jest.mock("@/features/streamer-dashboard/charts/ChartStates", () => ({
  ChartLoading: () => <div>loading</div>,
  ChartError: () => <div>error</div>,
  ChartEmpty: () => <div>empty</div>,
  ChartDataLimitedBanner: () => <div>limited</div>,
}));

const mockUseUiPreferences = jest.fn();
jest.mock("@/features/streamer-dashboard/hooks/useUiPreferences", () => ({
  useUiPreferences: () => mockUseUiPreferences(),
  PREFERENCE_ITEMS: [
    { key: "showSummaryCards", icon: "📊" },
    { key: "showTimeSeriesChart", icon: "📈" },
    { key: "showHeatmapChart", icon: "🔥" },
    { key: "showSubscriptionChart", icon: "⭐" },
  ],
}));

jest.mock("@/lib/logger", () => ({
  authLogger: { error: jest.fn(), warn: jest.fn() },
}));

import StreamerDashboard from "../page";

describe("StreamerDashboard - preferences gating", () => {
  beforeEach(() => {
    mockUseUiPreferences.mockReturnValue({
      preferences: {
        showSummaryCards: false,
        showTimeSeriesChart: false,
        showHeatmapChart: false,
        showSubscriptionChart: false,
        showGameStatsChart: false,
      },
      togglePreference: jest.fn(),
      isLoaded: true,
      visibleCount: 0,
    });
  });

  it("should hide all dashboard sections when preferences are all false", async () => {
    render(<StreamerDashboard />);

    await waitFor(() => {
      expect(screen.getByTestId("dashboard-header")).toBeInTheDocument();
    });

    expect(screen.queryByTestId("summary-section")).not.toBeInTheDocument();
    expect(screen.queryByTestId("timeseries-section")).not.toBeInTheDocument();
    expect(screen.queryByTestId("heatmap-section")).not.toBeInTheDocument();
    expect(screen.queryByTestId("subscription-section")).not.toBeInTheDocument();
    expect(screen.queryByTestId("game-stats-section")).not.toBeInTheDocument();
    expect(screen.getByText("allHidden")).toBeInTheDocument();
  });
});
