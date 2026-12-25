import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { viewerApi } from "@/lib/api/viewer";
import { useAuthSession } from "@/features/auth/AuthContext";

import ViewerChannelStatsPage from "../page";

// 第 6 輪審查 CD：換範圍失敗時保留頁面與選擇器、退回上一個成功範圍並顯示行內錯誤；
// 首次載入就失敗才整頁錯誤。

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

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, prefetch: jest.fn() }),
  useParams: () => ({ channelId: "ch1" }),
}));

jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: jest.fn(),
}));

jest.mock("@/lib/api/auth", () => ({
  isViewer: () => true,
}));

jest.mock("@/lib/api/viewer", () => ({
  viewerApi: { getChannelDetailAll: jest.fn() },
}));

// 圖表與子區塊與本測試無關
jest.mock("@/features/viewer-dashboard/components/MessageStatsSummary", () => ({
  MessageStatsSummary: () => null,
}));
jest.mock("@/features/viewer-dashboard/components/MessageTrendChart", () => ({
  MessageTrendChart: () => null,
}));
jest.mock("@/features/viewer-dashboard/components/InteractionBreakdownChart", () => ({
  InteractionBreakdownChart: () => null,
}));
jest.mock("@/features/streamer-dashboard/charts/GameStatsChart", () => ({
  GameStatsChart: () => null,
}));
jest.mock("@/features/viewer-dashboard/components/ChannelVideosSection", () => ({
  ChannelVideosSection: () => null,
}));
jest.mock("@/features/viewer-dashboard/components/ViewerTrendsChart", () => ({
  ViewerTrendsChart: () => null,
}));
jest.mock("@/features/viewer-dashboard/components/StreamHourlyDialog", () => ({
  StreamHourlyDialog: () => null,
}));
jest.mock("@/features/viewer-dashboard/components/DaySessionsDialog", () => ({
  DaySessionsDialog: () => null,
}));
jest.mock("@/features/viewer-dashboard/components/WatchTimeTrendChart", () => ({
  WatchTimeTrendChart: () => null,
}));

const mockGetChannelDetailAll = viewerApi.getChannelDetailAll as jest.Mock;

function makeDetail(totalWatchHours: number) {
  return {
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
        totalWatchHours,
        sessionCount: 1,
        totalMessages: 0,
        totalEmotes: 0,
        averageWatchMinutesPerDay: 0,
        firstWatchDate: null,
        lastWatchDate: null,
      },
    },
    messageStats: null,
    gameStats: null,
    viewerTrends: null,
  };
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <ViewerChannelStatsPage />
    </QueryClientProvider>
  );
  return { ...utils, queryClient };
}

describe("ViewerChannelStatsPage range errors", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (useAuthSession as jest.Mock).mockReturnValue({
      user: { viewerId: "v1", role: "viewer" },
      loading: false,
    });
  });

  it("keeps the page and selector, reverts the range and shows an inline error", async () => {
    const user = userEvent.setup();
    mockGetChannelDetailAll.mockImplementation((_id: string, days: number) =>
      days === 7 ? Promise.reject(new Error("boom")) : Promise.resolve(makeDetail(12))
    );

    renderPage();
    expect(await screen.findByText("12")).toBeInTheDocument();
    // ZZ：唯一 main 含 h1，麵包屑 header 在 main 外
    const main = screen.getByRole("main");
    expect(main).toContainElement(screen.getByRole("heading", { level: 1 }));
    expect(main).not.toContainElement(screen.getByRole("button", { name: "nav.viewerDashboard" }));

    await user.click(screen.getByRole("radio", { name: "days7" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("timeRange.loadFailed");
    // 頁面保留、資料仍是上一個範圍、選擇器可用且退回 30 天
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.queryByText("channel.backToDashboard")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "days30" })).toHaveAttribute("aria-checked", "true")
    );
    // KF：退回後行內錯誤訊息仍在，不被成功 effect 清掉
    expect(screen.getByRole("alert")).toHaveTextContent("timeRange.loadFailed");
    expect(screen.getByRole("radio", { name: "days90" })).not.toBeDisabled();

    // 換到其他可成功的範圍後錯誤訊息消失
    await user.click(screen.getByRole("radio", { name: "days90" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(mockGetChannelDetailAll).toHaveBeenLastCalledWith("ch1", 90, null);
  });

  // 第 6 輪審查 KB（JU regression）：背景重抓失敗保留畫面
  it("keeps stats when background refetch fails (JU)", async () => {
    mockGetChannelDetailAll.mockResolvedValue(makeDetail(12));
    const { queryClient } = renderPage();
    expect(await screen.findByText("12")).toBeInTheDocument();

    mockGetChannelDetailAll.mockRejectedValue(new Error("boom"));
    await queryClient.refetchQueries();

    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.queryByText("channel.backToDashboard")).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "days30" })).toHaveAttribute("aria-checked", "true");
  });

  it("shows the full-page error when the first load fails", async () => {
    mockGetChannelDetailAll.mockRejectedValue(new Error("boom"));

    renderPage();

    // VV（ERR-4）：不再直接顯示英文 message，改在地化（mock t 回鍵名）
    expect(await screen.findByText("generic")).toBeInTheDocument();
    // ZZ：首載失敗分支唯一 main 含錯誤文字
    expect(screen.getByRole("main")).toContainElement(screen.getByText("generic"));
    expect(screen.getByRole("button", { name: "channel.backToDashboard" })).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
  });
});
