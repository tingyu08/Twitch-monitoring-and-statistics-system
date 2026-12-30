import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { addDays, format, startOfMonth, subDays } from "date-fns";

import { viewerApi } from "@/lib/api/viewer";
import { useAuthSession } from "@/features/auth/AuthContext";

import ViewerChannelStatsPage from "../page";

// 換範圍失敗時保留頁面與選擇器、退回上一個成功範圍並顯示行內錯誤；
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

// 拆分前特徵測試。圖表與子區塊改渲染標記並可觸發
// callback，鎖住頁面傳入的 props 與點日開對話框的分支，拆分後須全綠。
jest.mock("@/features/viewer-dashboard/components/MessageStatsSummary", () => ({
  MessageStatsSummary: () => <div data-testid="message-stats-summary" />,
}));
jest.mock("@/features/viewer-dashboard/components/MessageTrendChart", () => ({
  MessageTrendChart: ({ data }: { data: unknown[] }) => (
    <div data-testid="message-trend-chart" data-len={data.length} />
  ),
}));
jest.mock("@/features/viewer-dashboard/components/InteractionBreakdownChart", () => ({
  InteractionBreakdownChart: () => <div data-testid="interaction-chart" />,
}));
jest.mock("@/features/streamer-dashboard/charts/GameStatsChart", () => ({
  GameStatsChart: ({ data, loading }: { data: unknown[]; loading: boolean }) => (
    <div data-testid="game-stats-chart" data-len={data.length} data-loading={String(loading)} />
  ),
}));
jest.mock("@/features/viewer-dashboard/components/ChannelVideosSection", () => ({
  ChannelVideosSection: ({ channelId }: { channelId: string }) => (
    <div data-testid="channel-videos" data-channel-id={channelId} />
  ),
}));
jest.mock("@/features/viewer-dashboard/components/ViewerTrendsChart", () => ({
  ViewerTrendsChart: ({
    data,
    loading,
    onDayClick,
  }: {
    data: unknown[];
    loading: boolean;
    onDayClick: (sessions: unknown[], date: string) => void;
  }) => {
    const sessionA = { date: "2026-12-20", sessionId: "s1", title: "Stream One" };
    const sessionB = { date: "2026-12-20", sessionId: "s2", title: "Stream Two" };
    return (
      <div data-testid="viewer-trends-chart" data-len={data.length} data-loading={String(loading)}>
        <button type="button" onClick={() => onDayClick([sessionA], "2026-12-20")}>
          trend-single
        </button>
        <button type="button" onClick={() => onDayClick([sessionA, sessionB], "2026-12-20")}>
          trend-multi
        </button>
      </div>
    );
  },
}));
jest.mock("@/features/viewer-dashboard/components/StreamHourlyDialog", () => ({
  StreamHourlyDialog: (props: {
    open: boolean;
    channelId: string;
    date: string | null;
    sessionId: string | null;
    title: string | null;
  }) => (
    <div
      data-testid="stream-hourly-dialog"
      data-open={String(props.open)}
      data-channel-id={props.channelId}
      data-date={props.date ?? ""}
      data-session-id={props.sessionId ?? ""}
      data-title={props.title ?? ""}
    />
  ),
}));
jest.mock("@/features/viewer-dashboard/components/DaySessionsDialog", () => ({
  DaySessionsDialog: (props: {
    open: boolean;
    date: string | null;
    sessions: { sessionId: string }[];
    onSelectSession: (session: { sessionId: string }) => void;
  }) => (
    <div
      data-testid="day-sessions-dialog"
      data-open={String(props.open)}
      data-date={props.date ?? ""}
    >
      {props.sessions.map((session) => (
        <button
          key={session.sessionId}
          type="button"
          onClick={() => props.onSelectSession(session)}
        >
          {`pick-${session.sessionId}`}
        </button>
      ))}
    </div>
  ),
}));
jest.mock("@/features/viewer-dashboard/components/WatchTimeTrendChart", () => ({
  WatchTimeTrendChart: ({ data }: { data: unknown }) => {
    // 記錄 data 參照，驗 chartData useMemo 身分穩定
    const g = globalThis as { __watchTrendData?: unknown[] };
    g.__watchTrendData = [...(g.__watchTrendData ?? []), data];
    return <div data-testid="watch-trend-chart" data-points={JSON.stringify(data)} />;
  },
}));

const mockGetChannelDetailAll = viewerApi.getChannelDetailAll as jest.Mock;

// 真 DayPicker 選日 helper（比照 DateRangePicker.real.test）——選擇器
// 預設顯示今天往前 30 天那個月，取該月 3/10/12 號，一定早於今天。
const SHOWN_MONTH = startOfMonth(subDays(new Date(), 30));
const DAY_A = addDays(SHOWN_MONTH, 2);
const DAY_B = addDays(SHOWN_MONTH, 9);
const DAY_C = addDays(SHOWN_MONTH, 11);
function dayButton(container: HTMLElement, date: Date): HTMLButtonElement {
  const cell = container.querySelector(`[data-day="${format(date, "yyyy-MM-dd")}"]`);
  const button = cell?.querySelector("button");
  if (!button) throw new Error(`day ${format(date, "yyyy-MM-dd")} not rendered`);
  return button;
}

interface MockChannelDetail {
  channelStats: {
    channel: { id: string; name: string; displayName: string; avatarUrl: string; isLive: boolean };
    dailyStats: Array<{
      date: string;
      watchHours: number;
      messageCount: number;
      emoteCount: number;
    }>;
    summary: {
      totalWatchHours: number;
      sessionCount: number;
      totalMessages: number;
      totalEmotes: number;
      averageWatchMinutesPerDay: number;
      firstWatchDate: string | null;
      lastWatchDate: string | null;
    };
  };
  messageStats: {
    summary: Record<string, unknown>;
    dailyBreakdown: Array<{ date: string }>;
    interactionBreakdown: unknown[];
  } | null;
  gameStats: Array<{ gameName: string }> | null;
  viewerTrends: Array<{ date: string; sessionId: string; title: string }> | null;
}

function makeDetail(totalWatchHours: number, patch?: (detail: MockChannelDetail) => void) {
  const detail: MockChannelDetail = {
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
  patch?.(detail);
  return detail;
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
    // 唯一 main 含 h1，麵包屑 header 在 main 外
    const main = screen.getByRole("main");
    expect(main).toContainElement(screen.getByRole("heading", { level: 1 }));
    const breadcrumb = screen.getByRole("button", { name: "nav.viewerDashboard" });
    expect(main).not.toContainElement(breadcrumb);
    // 麵包屑的頻道名須可斷行，否則長名稱會撐寬手機整頁
    expect(breadcrumb.parentElement?.lastElementChild).toHaveTextContent("Chan");
    expect(breadcrumb.parentElement?.lastElementChild).toHaveClass("wrap-anywhere");

    // 退回過程不得閃整頁錯誤（拿掉 revertingAfterError 的變異須轉紅）
    // 退回幀不得卸載選擇器子樹（舊 spinner 早退先卸載、焦點還原
    // pending 遺失）；查 removedNodes 而非當下 DOM，同一節點為主鎖。
    const days7 = screen.getByRole("radio", { name: "days7" });
    const radiogroup = screen.getByRole("radiogroup");
    let sawFullPageError = false;
    let radiogroupRemoved = false;
    const observer = new MutationObserver((mutations) => {
      if (document.body.textContent?.includes("channel.backToDashboard")) {
        sawFullPageError = true;
      }
      for (const mutation of mutations) {
        mutation.removedNodes.forEach((node) => {
          if (node === radiogroup || (node instanceof Node && node.contains(radiogroup))) {
            radiogroupRemoved = true;
          }
        });
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    await user.click(days7);

    expect(await screen.findByRole("alert")).toHaveTextContent("timeRange.loadFailed");
    observer.disconnect();
    expect(sawFullPageError).toBe(false);
    expect(radiogroupRemoved).toBe(false);
    // 同一 DOM 節點（未重掛）、焦點仍在 days7（aria-disabled 不掉焦）
    expect(screen.getByRole("radio", { name: "days7" })).toBe(days7);
    expect(document.activeElement).toBe(days7);
    // 頁面保留、資料仍是上一個範圍、選擇器可用且退回 30 天
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.queryByText("channel.backToDashboard")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "days30" })).toHaveAttribute("aria-checked", "true")
    );
    // 退回後行內錯誤訊息仍在，不被成功 effect 清掉
    expect(screen.getByRole("alert")).toHaveTextContent("timeRange.loadFailed");
    // 預設鈕改 aria-disabled，toBeDisabled 不看它會假綠，改查屬性
    expect(screen.getByRole("radio", { name: "days90" })).not.toHaveAttribute(
      "aria-disabled",
      "true"
    );

    // 換到其他可成功的範圍後錯誤訊息消失
    await user.click(screen.getByRole("radio", { name: "days90" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(mockGetChannelDetailAll).toHaveBeenLastCalledWith("ch1", 90, null);
  });

  // custom 退回 custom——resetKey 只在此路徑有作用（退回 preset 時
  // active effect 已代清），且 pendingRestore 須跨失敗退回存活還原焦點。
  it("reverts a failed custom range, restores trigger focus and allows reselecting it", async () => {
    const user = userEvent.setup();
    let failedRangeCalls = 0;
    mockGetChannelDetailAll.mockImplementation(
      (_id: string, _days: number, customRange?: { startDate: Date; endDate: Date } | null) => {
        if (customRange && customRange.endDate.getTime() === DAY_C.getTime()) {
          failedRangeCalls += 1;
          return Promise.reject(new Error("boom"));
        }
        return Promise.resolve(makeDetail(12));
      }
    );

    const { container } = renderPage();
    expect(await screen.findByText("12")).toBeInTheDocument();

    // 先選 3-10 成功（lastGood = custom 3-10）
    await user.click(screen.getByRole("button", { name: "selectRange" }));
    await user.click(dayButton(container, DAY_A));
    await user.click(dayButton(container, DAY_B));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "selected" })).toHaveTextContent(
        `${format(DAY_A, "MM/dd")} - ${format(DAY_B, "MM/dd")}`
      )
    );

    // 再選 3-12 失敗：退回 3-10、行內錯誤、焦點回 trigger。
    // 標籤顯示仍生效的 3-10（appliedRange），非「自訂日期」；
    // 翻譯 mock 名稱失敗前後同為 selected，須 waitFor 驗文字 A-B 非 A-C，
    // 且 alert 仍在（appliedRange 灌回內部 state 會清掉錯誤訊息）。
    await user.click(screen.getByRole("button", { name: "selected" }));
    await user.click(dayButton(container, DAY_A));
    await user.click(dayButton(container, DAY_C));
    expect(await screen.findByRole("alert")).toHaveTextContent("timeRange.loadFailed");
    const trigger = screen.getByRole("button", { name: "selected" });
    await waitFor(() =>
      expect(trigger).toHaveTextContent(`${format(DAY_A, "MM/dd")} - ${format(DAY_B, "MM/dd")}`)
    );
    expect(trigger).not.toHaveTextContent(format(DAY_C, "MM/dd"));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(screen.getByRole("alert")).toHaveTextContent("timeRange.loadFailed");
    expect(failedRangeCalls).toBe(1);

    // 去重已清：再選同一段 3-12 重新呼叫 API（再次失敗）
    await user.click(trigger);
    await user.click(dayButton(container, DAY_A));
    await user.click(dayButton(container, DAY_C));
    await waitFor(() => expect(failedRangeCalls).toBe(2));
    expect(await screen.findByRole("alert")).toHaveTextContent("timeRange.loadFailed");
    // userEvent 步驟多，全套平行跑時單案可能超過預設 5 秒
  }, 15000);

  // custom → preset 失敗退回 custom——清內部選取的是 active effect
  // 而非 resetKey，標籤同樣須顯示生效範圍。
  it("shows the applied custom range after a preset range fails and reverts", async () => {
    const user = userEvent.setup();
    mockGetChannelDetailAll.mockImplementation((_id: string, days: number) =>
      days === 7 ? Promise.reject(new Error("boom")) : Promise.resolve(makeDetail(12))
    );
    const { container } = renderPage();
    expect(await screen.findByText("12")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "selectRange" }));
    await user.click(dayButton(container, DAY_A));
    await user.click(dayButton(container, DAY_B));
    const trigger = await screen.findByRole("button", { name: "selected" });
    await waitFor(() =>
      expect(trigger).toHaveTextContent(`${format(DAY_A, "MM/dd")} - ${format(DAY_B, "MM/dd")}`)
    );

    await user.click(screen.getByRole("radio", { name: "days7" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("timeRange.loadFailed");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "selected" })).toHaveTextContent(
        `${format(DAY_A, "MM/dd")} - ${format(DAY_B, "MM/dd")}`
      )
    );
    expect(screen.getByRole("alert")).toHaveTextContent("timeRange.loadFailed");
  });

  // authUnknown 背景重試（user=null、loading=true）不得早退卸載
  // 選擇器；身分確定未登入（authUnknown=false）才擋內容並導頁。
  // 必須先看到內容再 rerender，否則 spinner 可能來自 showSpinner 假綠。
  it("keeps the selector mounted during auth-unknown retry, blocks when logged out", async () => {
    mockGetChannelDetailAll.mockResolvedValue(makeDetail(12));
    const { rerender, queryClient } = renderPage();
    expect(await screen.findByText("12")).toBeInTheDocument();
    const radiogroup = screen.getByRole("radiogroup");
    const days30 = screen.getByRole("radio", { name: "days30" });
    days30.focus();
    expect(document.activeElement).toBe(days30);

    (useAuthSession as jest.Mock).mockReturnValue({
      user: null,
      loading: true,
      authUnknown: true,
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <ViewerChannelStatsPage />
      </QueryClientProvider>
    );
    expect(screen.getByRole("radiogroup")).toBe(radiogroup);
    expect(document.activeElement).toBe(days30);
    expect(screen.getByText("12")).toBeInTheDocument();

    (useAuthSession as jest.Mock).mockReturnValue({
      user: null,
      loading: false,
      authUnknown: false,
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <ViewerChannelStatsPage />
      </QueryClientProvider>
    );
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    expect(screen.queryByText("12")).not.toBeInTheDocument();
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/"));
  });

  // 自訂範圍載入中遇 auth 背景重試，選擇器不卸載，載入完成標籤
  // 仍是所選日期、焦點還原 trigger（pendingRestore 跨重試存活）。
  it("keeps pending focus restore across auth retry during custom load", async () => {
    const user = userEvent.setup();
    let resolveCustom: ((detail: unknown) => void) | null = null;
    mockGetChannelDetailAll.mockImplementation(
      (_id: string, _days: number, customRange?: { startDate: Date; endDate: Date } | null) =>
        customRange
          ? new Promise((resolve) => {
              resolveCustom = resolve;
            })
          : Promise.resolve(makeDetail(12))
    );
    const { container, rerender, queryClient } = renderPage();
    expect(await screen.findByText("12")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "selectRange" }));
    await user.click(dayButton(container, DAY_A));
    await user.click(dayButton(container, DAY_B));
    const trigger = screen.getByRole("button", { name: "selected" });
    expect(trigger).toBeDisabled(); // 載入中

    (useAuthSession as jest.Mock).mockReturnValue({
      user: null,
      loading: true,
      authUnknown: true,
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <ViewerChannelStatsPage />
      </QueryClientProvider>
    );
    expect(screen.getByRole("button", { name: "selected" })).toBe(trigger);

    await act(async () => {
      resolveCustom?.(makeDetail(12));
    });
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger).toHaveTextContent(`${format(DAY_A, "MM/dd")} - ${format(DAY_B, "MM/dd")}`);
  });

  // 背景重抓失敗保留畫面
  it("keeps stats when background refetch fails (JU)", async () => {
    mockGetChannelDetailAll.mockResolvedValue(makeDetail(12));
    const { queryClient } = renderPage();
    expect(await screen.findByText("12")).toBeInTheDocument();

    mockGetChannelDetailAll.mockRejectedValue(new Error("boom"));
    await queryClient.refetchQueries();

    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.queryByText("channel.backToDashboard")).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "days30" })).toHaveAttribute("aria-checked", "true");
    // 背景重抓失敗不得觸發退回/行內錯誤（拿掉 result guard 的變異須轉紅）；
    // 先等錯誤 effect 有機會跑完再斷言，避免在 effect 前就通過的假綠
    expect(mockGetChannelDetailAll.mock.calls.length).toBeGreaterThan(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
  });

  it("shows the full-page error when the first load fails", async () => {
    mockGetChannelDetailAll.mockRejectedValue(new Error("boom"));

    renderPage();

    // 不再直接顯示英文 message，改在地化（mock t 回鍵名）
    expect(await screen.findByText("generic")).toBeInTheDocument();
    // 整頁錯誤走 alert 槽位播報（role 在 p、main 地標保留）
    expect(screen.getByRole("alert")).toHaveTextContent("generic");
    // 首載失敗分支唯一 main 含錯誤文字
    expect(screen.getByRole("main")).toContainElement(screen.getByText("generic"));
    expect(screen.getByRole("button", { name: "channel.backToDashboard" })).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
  });
  // 首載失敗後輪詢重抓（無資料回 pending、error 清空）保留
  // 錯誤畫面與同一 DOM 節點，返回鈕不失焦、alert 不重播
  it("keeps the full-page error mounted during polling refetch", async () => {
    mockGetChannelDetailAll.mockRejectedValue(new Error("boom"));
    const { queryClient } = renderPage();
    const alert = await screen.findByRole("alert");
    const backButton = screen.getByRole("button", { name: "channel.backToDashboard" });
    backButton.focus();
    expect(document.activeElement).toBe(backButton);

    let rejectRefetch: ((error: Error) => void) | undefined;
    mockGetChannelDetailAll.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectRefetch = reject;
        })
    );
    let refetchPromise: Promise<unknown> | undefined;
    act(() => {
      refetchPromise = queryClient.refetchQueries();
    });
    await waitFor(() => expect(mockGetChannelDetailAll.mock.calls.length).toBeGreaterThan(1));
    // 重抓進行中：錯誤畫面與節點保留、不翻 spinner
    expect(screen.getByRole("alert")).toBe(alert);
    expect(screen.getByRole("button", { name: "channel.backToDashboard" })).toBe(backButton);
    expect(document.activeElement).toBe(backButton);

    await act(async () => {
      rejectRefetch?.(new Error("boom again"));
      await refetchPromise;
    });
    expect(screen.getByRole("alert")).toBe(alert);
    expect(document.activeElement).toBe(backButton);
  });
});

describe("ViewerChannelStatsPage characterization (AAE)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (useAuthSession as jest.Mock).mockReturnValue({
      user: { viewerId: "v1", role: "viewer" },
      loading: false,
    });
  });

  it("renders summary cards, dates, header and navigation targets", async () => {
    const user = userEvent.setup();
    mockGetChannelDetailAll.mockResolvedValue(
      makeDetail(12, (d) => {
        d.channelStats.channel.isLive = true;
        d.channelStats.summary.lastWatchDate = "2026-12-01T10:00:00Z";
        d.channelStats.dailyStats = [
          { date: "2026-12-20", watchHours: 2, messageCount: 3, emoteCount: 4 },
        ];
      })
    );

    renderPage();

    expect(await screen.findByText("12")).toBeInTheDocument();
    // 值須與對應標籤同卡（兩卡值對調的變異須轉紅）
    const cardOf = (value: string) => screen.getByText(value).parentElement;
    expect(cardOf("12")).toHaveTextContent("stats.totalWatchHours");
    expect(cardOf("3")).toHaveTextContent("stats.watchCount");
    expect(cardOf("45")).toHaveTextContent("stats.totalMessages");
    expect(cardOf("6")).toHaveTextContent("stats.emotes");
    expect(cardOf("78")).toHaveTextContent("stats.dailyAvgMinutes");
    // first/lastWatchDate 只取日期部分且不可互用
    expect(cardOf("2025-03-04")).toHaveTextContent("stats.firstWatch");
    expect(cardOf("2026-12-01")).toHaveTextContent("stats.lastWatch");
    expect(screen.getByText("LIVE")).toBeInTheDocument();
    expect(screen.getByText("@chan")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /channel.goToWatch/ })).toHaveAttribute(
      "href",
      "https://twitch.tv/chan"
    );
    // chartData 日期 slice(5)
    const watchChart = await screen.findByTestId("watch-trend-chart");
    expect(watchChart.getAttribute("data-points")).toContain('"date":"12-20"');
    expect(screen.getByText(/stats.pastDays/)).toBeInTheDocument();
    // 無 messageStats/gameStats/viewerTrends 時對應區塊不渲染，videos 帶 channelId
    expect(screen.queryByTestId("message-stats-summary")).not.toBeInTheDocument();
    expect(screen.queryByTestId("game-stats-chart")).not.toBeInTheDocument();
    expect(screen.queryByTestId("viewer-trends-chart")).not.toBeInTheDocument();
    expect(screen.getByTestId("channel-videos")).toHaveAttribute("data-channel-id", "ch1");

    await user.click(screen.getByRole("button", { name: /channel.viewFootprint/ }));
    expect(mockPush).toHaveBeenCalledWith("/dashboard/viewer/footprint/ch1");
    await user.click(screen.getByRole("button", { name: "nav.viewerDashboard" }));
    expect(mockPush).toHaveBeenCalledWith("/dashboard/viewer");
  });

  it("hides LIVE badge when offline and states 365 days for all range", async () => {
    const user = userEvent.setup();
    mockGetChannelDetailAll.mockResolvedValue(makeDetail(12));

    renderPage();
    expect(await screen.findByText("12")).toBeInTheDocument();
    expect(screen.queryByText("LIVE")).not.toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: "all" }));
    // 「全部」實際查過去 365 天，標題照實寫天數、不宣稱全部資料
    await waitFor(() => expect(mockGetChannelDetailAll).toHaveBeenLastCalledWith("ch1", 365, null));
    const heading = screen.getByRole("heading", { name: /stats\.watchTrend/ });
    expect(heading).toHaveTextContent("stats.pastDays");
    expect(heading).not.toHaveTextContent("stats.allData");
  });

  // 自訂範圍載入中圖表還是上一個範圍，標題須維持舊標示，
  // 載入完成才換自訂範圍；直接寫「過去 N 天」是標示不符。
  it("keeps the shown-range heading while a custom range loads, then switches", async () => {
    const user = userEvent.setup();
    let resolveCustom: (() => void) | null = null;
    mockGetChannelDetailAll.mockImplementation(
      (_id: string, _days: number, customRange?: { startDate: Date; endDate: Date } | null) =>
        customRange
          ? new Promise((resolve) => {
              resolveCustom = () => resolve(makeDetail(12));
            })
          : Promise.resolve(makeDetail(12))
    );
    const { container } = renderPage();
    expect(await screen.findByText("12")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /stats\.watchTrend/ })).toHaveTextContent(
      "stats.pastDays"
    );

    await user.click(screen.getByRole("button", { name: "selectRange" }));
    await user.click(dayButton(container, DAY_A));
    await user.click(dayButton(container, DAY_B));
    await waitFor(() => expect(resolveCustom).not.toBeNull());
    // 載入中：圖表仍是過去 30 天資料，標題不可先寫自訂範圍
    expect(screen.getByRole("heading", { name: /stats\.watchTrend/ })).toHaveTextContent(
      "stats.pastDays"
    );
    expect(screen.getByRole("heading", { name: /stats\.watchTrend/ })).not.toHaveTextContent(
      "timeRange.customRange"
    );

    await act(async () => {
      resolveCustom?.();
    });
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: /stats\.watchTrend/ })).toHaveTextContent(
        "timeRange.customRange"
      )
    );
    expect(screen.getByRole("heading", { name: /stats\.watchTrend/ })).not.toHaveTextContent(
      "stats.pastDays"
    );
  }, 15000);

  it("renders chat/game/trends sections and opens hourly dialog directly for a single session", async () => {
    const user = userEvent.setup();
    mockGetChannelDetailAll.mockResolvedValue(
      makeDetail(12, (d) => {
        d.messageStats = {
          summary: {},
          dailyBreakdown: [{ date: "2026-12-20" }],
          interactionBreakdown: [],
        };
        d.gameStats = [{ gameName: "Game" }];
        d.viewerTrends = [{ date: "2026-12-20", sessionId: "s1", title: "Stream One" }];
      })
    );

    renderPage();
    expect(await screen.findByTestId("message-stats-summary")).toBeInTheDocument();
    expect(screen.getByTestId("message-trend-chart")).toHaveAttribute("data-len", "1");
    expect(screen.getByTestId("interaction-chart")).toBeInTheDocument();
    expect(await screen.findByTestId("game-stats-chart")).toHaveAttribute("data-len", "1");
    expect(await screen.findByTestId("viewer-trends-chart")).toHaveAttribute("data-len", "1");
    expect(screen.getByTestId("stream-hourly-dialog")).toHaveAttribute("data-open", "false");
    expect(screen.getByTestId("day-sessions-dialog")).toHaveAttribute("data-open", "false");

    await user.click(screen.getByRole("button", { name: "trend-single" }));

    const hourly = screen.getByTestId("stream-hourly-dialog");
    expect(hourly).toHaveAttribute("data-open", "true");
    expect(hourly).toHaveAttribute("data-channel-id", "ch1");
    expect(hourly).toHaveAttribute("data-date", "2026-12-20");
    expect(hourly).toHaveAttribute("data-session-id", "s1");
    expect(hourly).toHaveAttribute("data-title", "Stream One");
    expect(screen.getByTestId("day-sessions-dialog")).toHaveAttribute("data-open", "false");
  });

  it("opens day sessions list for multiple sessions, then hourly dialog on pick", async () => {
    const user = userEvent.setup();
    mockGetChannelDetailAll.mockResolvedValue(
      makeDetail(12, (d) => {
        d.viewerTrends = [{ date: "2026-12-20", sessionId: "s1", title: "Stream One" }];
      })
    );

    renderPage();
    await user.click(await screen.findByRole("button", { name: "trend-multi" }));

    const dayDialog = screen.getByTestId("day-sessions-dialog");
    expect(dayDialog).toHaveAttribute("data-open", "true");
    expect(dayDialog).toHaveAttribute("data-date", "2026-12-20");
    expect(screen.getByTestId("stream-hourly-dialog")).toHaveAttribute("data-open", "false");

    await user.click(screen.getByRole("button", { name: "pick-s2" }));

    expect(screen.getByTestId("day-sessions-dialog")).toHaveAttribute("data-open", "false");
    const hourly = screen.getByTestId("stream-hourly-dialog");
    expect(hourly).toHaveAttribute("data-open", "true");
    expect(hourly).toHaveAttribute("data-session-id", "s2");
    expect(hourly).toHaveAttribute("data-title", "Stream Two");
  });

  it("does not render game section for empty gameStats", async () => {
    mockGetChannelDetailAll.mockResolvedValue(
      makeDetail(12, (d) => {
        d.gameStats = [];
      })
    );

    renderPage();
    expect(await screen.findByText("12")).toBeInTheDocument();
    expect(screen.queryByText("streamer.charts.gameSelection")).not.toBeInTheDocument();
    expect(screen.queryByTestId("game-stats-chart")).not.toBeInTheDocument();
  });

  it("shows '-' for null first/last watch dates", async () => {
    mockGetChannelDetailAll.mockResolvedValue(
      makeDetail(12, (d) => {
        d.channelStats.summary.firstWatchDate = null;
      })
    );
    renderPage();
    expect(await screen.findByText("12")).toBeInTheDocument();
    expect(screen.getAllByText("-")).toHaveLength(2);
  });

  it("keeps hourly dialog open across auth loading, range revert and viewerTrends null", async () => {
    const user = userEvent.setup();
    const withTrends = makeDetail(12, (d) => {
      d.viewerTrends = [{ date: "2026-12-20", sessionId: "s1", title: "Stream One" }];
    });
    mockGetChannelDetailAll.mockImplementation((_id: string, days: number) =>
      days === 7 ? Promise.reject(new Error("boom")) : Promise.resolve(withTrends)
    );
    const { rerender, queryClient } = renderPage();
    await user.click(await screen.findByRole("button", { name: "trend-single" }));
    expect(screen.getByTestId("stream-hourly-dialog")).toHaveAttribute("data-open", "true");

    // auth 背景重抓不再早退卸載子樹，對話框同一節點全程掛載且開著
    const dialogNode = screen.getByTestId("stream-hourly-dialog");
    (useAuthSession as jest.Mock).mockReturnValue({
      user: { viewerId: "v1", role: "viewer" },
      loading: true,
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <ViewerChannelStatsPage />
      </QueryClientProvider>
    );
    expect(screen.getByTestId("stream-hourly-dialog")).toBe(dialogNode);
    expect(dialogNode).toHaveAttribute("data-open", "true");
    (useAuthSession as jest.Mock).mockReturnValue({
      user: { viewerId: "v1", role: "viewer" },
      loading: false,
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <ViewerChannelStatsPage />
      </QueryClientProvider>
    );
    expect(await screen.findByTestId("stream-hourly-dialog")).toHaveAttribute("data-open", "true");

    // 換範圍失敗退回後對話框仍開著
    await user.click(screen.getByRole("radio", { name: "days7" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByTestId("stream-hourly-dialog")).toHaveAttribute("data-open", "true");

    // 輪詢回 viewerTrends:null（部分失敗）後對話框仍掛載且開著
    mockGetChannelDetailAll.mockResolvedValue(makeDetail(12));
    await queryClient.refetchQueries();
    await waitFor(() =>
      expect(screen.queryByTestId("viewer-trends-chart")).not.toBeInTheDocument()
    );
    expect(screen.getByTestId("stream-hourly-dialog")).toHaveAttribute("data-open", "true");
  });

  it("does not redirect while auth is unknown, and shows noData when detail is null", async () => {
    (useAuthSession as jest.Mock).mockReturnValue({
      user: null,
      loading: false,
      authUnknown: true,
    });
    mockGetChannelDetailAll.mockResolvedValue(null);
    renderPage();
    expect(await screen.findByText("channel.noData")).toBeInTheDocument();
    expect(mockPush).not.toHaveBeenCalledWith("/");
  });

  // 後端無頭像回 avatarUrl=""，header 不得渲染空 src，
  // 須走 ui-avatars fallback（與 ViewerChannelCard 同一 buildAvatarUrl）。
  it("falls back to ui-avatars when channel avatarUrl is empty (AAV)", async () => {
    mockGetChannelDetailAll.mockResolvedValue(
      makeDetail(12, (detail) => {
        detail.channelStats.channel.avatarUrl = "";
      })
    );
    const { container } = renderPage();
    await screen.findByText("12");
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toContain("https://ui-avatars.com/api/?name=Chan");
    expect(img?.getAttribute("src")).toContain("format=png");
  });

  it("redirects unauthenticated users to home", async () => {
    (useAuthSession as jest.Mock).mockReturnValue({ user: null, loading: false });
    mockGetChannelDetailAll.mockResolvedValue(makeDetail(12));

    renderPage();
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/"));
  });
});

// chartData 以 useMemo 穩定身分——watch-time-trend boundary
// 以 data 身分判斷新資料自動恢復 render 錯誤，每次 render 新陣列
// 會讓錯誤卡在父層每 render 重試一次。
describe("ViewerChannelStatsPage chartData identity (ACB)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (useAuthSession as jest.Mock).mockReturnValue({
      user: { viewerId: "v1", role: "viewer" },
      loading: false,
    });
    (globalThis as { __watchTrendData?: unknown[] }).__watchTrendData = [];
  });

  it("父層 re-render 時 chartData 參照不變", async () => {
    mockGetChannelDetailAll.mockResolvedValue(
      makeDetail(12, (detail) => {
        detail.channelStats.dailyStats = [
          { date: "2026-12-25", watchHours: 1, messageCount: 2, emoteCount: 3 },
        ];
      })
    );
    const { rerender, queryClient } = renderPage();
    expect(await screen.findByTestId("watch-trend-chart")).toBeInTheDocument();

    rerender(
      <QueryClientProvider client={queryClient}>
        <ViewerChannelStatsPage />
      </QueryClientProvider>
    );

    const seen = (globalThis as { __watchTrendData?: unknown[] }).__watchTrendData ?? [];
    const nonEmpty = seen.filter((d) => Array.isArray(d) && d.length > 0);
    expect(nonEmpty.length).toBeGreaterThanOrEqual(2);
    expect(nonEmpty[nonEmpty.length - 1]).toBe(nonEmpty[0]);
  });
});
