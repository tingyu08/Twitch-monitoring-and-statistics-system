import React from "react";
import { act, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { viewerApi } from "@/lib/api/viewer";
import { AuthProvider, useAuthSession } from "@/features/auth/AuthContext";
import { HttpClientError } from "@/lib/api/httpClient";

import ViewerChannelStatsPage from "../page";

// ACI 主鎖：用真 AuthProvider 走真實事故路徑——getMe 連續暫時失敗進
// authUnknown（user=null）後頁面顯示內容，15 秒後背景重試把 loading 翻
// true，舊早退整頁 spinner 卸載選擇器子樹（焦點/選取狀態遺失）。
// mock useAuthSession 的測試證明不了這條路徑（曾提案 user 非 null 才
// 續顯，mock 測試全綠但真實路徑 user 恆 null、照樣卸載）。

jest.mock("next/image", () => ({
  __esModule: true,
  default: function MockImage({
    priority: _priority,
    ...props
  }: React.ImgHTMLAttributes<HTMLImageElement> & { priority?: boolean }) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img alt="" {...props} />;
  },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), prefetch: jest.fn() }),
  useParams: () => ({ channelId: "ch1" }),
}));

jest.mock("@/lib/api/auth", () => ({
  captureAuthEpoch: jest.fn(() => 0),
  getMe: jest.fn(),
  isAuthEpochCurrent: jest.fn(() => true),
  logout: jest.fn(),
  isStreamer: () => false,
  isViewer: () => true,
}));

jest.mock("@/hooks/useExtensionSync", () => ({
  useExtensionSync: jest.fn(),
}));

jest.mock("@/lib/api/viewer", () => ({
  viewerApi: { getChannelDetailAll: jest.fn() },
}));

jest.mock("@/features/viewer-dashboard/components/MessageStatsSummary", () => ({
  MessageStatsSummary: () => <div data-testid="message-stats-summary" />,
}));
jest.mock("@/features/viewer-dashboard/components/MessageTrendChart", () => ({
  MessageTrendChart: () => <div data-testid="message-trend-chart" />,
}));
jest.mock("@/features/viewer-dashboard/components/InteractionBreakdownChart", () => ({
  InteractionBreakdownChart: () => <div data-testid="interaction-chart" />,
}));
jest.mock("@/features/streamer-dashboard/charts/GameStatsChart", () => ({
  GameStatsChart: () => <div data-testid="game-stats-chart" />,
}));
jest.mock("@/features/viewer-dashboard/components/ChannelVideosSection", () => ({
  ChannelVideosSection: () => <div data-testid="channel-videos" />,
}));
jest.mock("@/features/viewer-dashboard/components/ViewerTrendsChart", () => ({
  ViewerTrendsChart: () => <div data-testid="viewer-trends-chart" />,
}));
jest.mock("@/features/viewer-dashboard/components/StreamHourlyDialog", () => ({
  StreamHourlyDialog: () => <div data-testid="stream-hourly-dialog" />,
}));
jest.mock("@/features/viewer-dashboard/components/DaySessionsDialog", () => ({
  DaySessionsDialog: () => <div data-testid="day-sessions-dialog" />,
}));
jest.mock("@/features/viewer-dashboard/components/WatchTimeTrendChart", () => ({
  WatchTimeTrendChart: () => <div data-testid="watch-trend-chart" />,
}));

const mockGetMe = require("@/lib/api/auth").getMe as jest.Mock;
const mockGetChannelDetailAll = viewerApi.getChannelDetailAll as jest.Mock;

function AuthProbe() {
  const { user, loading, authUnknown } = useAuthSession();
  return (
    <div
      data-testid="auth-probe"
      data-user={user ? "yes" : "no"}
      data-loading={String(loading)}
      data-auth-unknown={String(authUnknown)}
    />
  );
}

const detail = {
  channelStats: {
    channel: {
      id: "ch1",
      name: "chan",
      displayName: "Chan",
      avatarUrl: "http://example.com/a.png",
      isLive: false,
    },
    dailyStats: [],
    summary: {
      totalWatchHours: 12,
      sessionCount: 3,
      totalMessages: 45,
      totalEmotes: 6,
      averageWatchMinutesPerDay: 78,
      firstWatchDate: "2025-03-04T05:06:07Z",
      lastWatchDate: null,
    },
  },
  messageStats: null,
  gameStats: null,
  viewerTrends: null,
};

describe("ViewerChannelStatsPage auth-unknown background retry (ACI)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetMe.mockReset();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("keeps the selector mounted and focused while the retry is in flight", async () => {
    // getMe 503 四次（初次＋三次退避重試）→ authUnknown；第五次（15 秒後
    // 背景重試）保持 pending，證明重試進行中
    for (let i = 0; i < 4; i += 1) {
      mockGetMe.mockRejectedValueOnce(new HttpClientError("unavailable", 503));
    }
    mockGetMe.mockImplementationOnce(() => new Promise(() => {}));
    mockGetChannelDetailAll.mockResolvedValue(detail);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <AuthProbe />
          <ViewerChannelStatsPage />
        </AuthProvider>
      </QueryClientProvider>
    );

    // 先 flush 首次 getMe 拒絕（排下 1s 退避），再逐段推進 1s/2s/4s
    await act(async () => {});
    for (const delay of [1000, 2000, 4000]) {
      await act(async () => {
        jest.advanceTimersByTime(delay);
      });
    }
    await act(async () => {});

    expect(mockGetMe).toHaveBeenCalledTimes(4);
    const probe = screen.getByTestId("auth-probe");
    expect(probe).toHaveAttribute("data-user", "no");
    expect(probe).toHaveAttribute("data-loading", "false");
    expect(probe).toHaveAttribute("data-auth-unknown", "true");
    // authUnknown 期間內容已顯示
    expect(screen.getByText("12")).toBeInTheDocument();
    const radiogroup = screen.getByRole("radiogroup");
    const days30 = screen.getByRole("radio", { name: "days30" });
    days30.focus();
    expect(document.activeElement).toBe(days30);

    // 15 秒後背景重試：getMe 第五次 pending；ACL 後 loading 只代表
    // 初載、背景重試不再翻 true（根治整頁載入中卸載內容）
    await act(async () => {
      jest.advanceTimersByTime(15000);
    });
    expect(mockGetMe).toHaveBeenCalledTimes(5);
    expect(probe).toHaveAttribute("data-loading", "false");
    expect(probe).toHaveAttribute("data-auth-unknown", "true");
    // 選擇器同一節點未卸載、焦點保留、內容續顯
    expect(screen.getByRole("radiogroup")).toBe(radiogroup);
    expect(document.activeElement).toBe(days30);
    expect(screen.getByText("12")).toBeInTheDocument();
  });
});
