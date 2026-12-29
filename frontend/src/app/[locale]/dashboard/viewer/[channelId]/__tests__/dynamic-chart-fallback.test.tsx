import type { ReactElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";

// mock next/dynamic 為「chunk 永遠不到」，一直渲染
// options.loading，鎖 channel 頁圖表 fallback 高度 class（拿掉
// loading 時 mock 回 null、斷言即紅；dialog 的 null fallback 無法以
// DOM 區分，由 eslint 守門鎖存在）。高度算式見各 dynamic 定義處註解。
// mockChunkFails=true 時模擬 chunk 載入失敗（render throw），
// 驗局部 error boundary 接住、不冒泡整頁。
let mockChunkFails = false;
jest.mock("next/dynamic", () => (_loader: unknown, options?: { loading?: () => unknown }) => {
  const PendingDynamic = () => {
    if (mockChunkFails) throw new Error("Loading chunk failed");
    return options?.loading ? (options.loading() as ReactElement) : null;
  };
  return PendingDynamic;
});

beforeEach(() => {
  mockChunkFails = false;
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

jest.mock("@/features/viewer-dashboard/components/MessageStatsSummary", () => ({
  MessageStatsSummary: () => null,
}));
jest.mock("@/features/viewer-dashboard/components/DaySessionsDialog", () => ({
  DaySessionsDialog: () => null,
}));

import { ChannelChatSection, ChannelGameSection, ChannelWatchTrend } from "../ChannelChartSections";
import { ChannelViewerTrendsSection } from "../ChannelViewerTrendsSection";

const t = (key: string) => key;

describe("ABQ dynamic chart fallback（channel 頁）", () => {
  it("MessageTrend/InteractionBreakdown fallback 同高 466 含卡片外觀", () => {
    const { container } = render(
      <ChannelChatSection
        t={t}
        messageStats={{ summary: {}, dailyBreakdown: [], interactionBreakdown: [] } as never}
      />
    );
    const fallbacks = container.querySelectorAll(".h-\\[466px\\]");
    expect(fallbacks).toHaveLength(2);
    fallbacks.forEach((el) => {
      expect(el).toHaveClass("rounded-xl");
      expect(el).toHaveClass("border");
      expect(el).toHaveClass("shadow");
    });
  });

  it("WatchTimeTrend fallback h-80", () => {
    render(
      <ChannelWatchTrend t={t} chartData={[]} timeRange="30" customRange={null} displayDays={30} />
    );
    expect(screen.getByText("loading").parentElement?.parentElement).toHaveClass("h-80");
  });

  it("GameStats（有 data）fallback theme-card 高 352", () => {
    render(<ChannelGameSection t={t} gameStats={[{ gameName: "g" } as never]} loading={false} />);
    const fallback = screen.getByText("loading").parentElement?.parentElement;
    expect(fallback).toHaveClass("theme-card");
    expect(fallback).toHaveClass("h-[352px]");
  });

  it("ViewerTrends fallback theme-card 高 422；dialog fallback 為 null 不佔位", () => {
    const dialogs = {
      handleDayClick: jest.fn(),
      isDaySessionsOpen: false,
      setIsDaySessionsOpen: jest.fn(),
      daySessionsDate: null,
      daySessionsList: [],
      handleSelectSession: jest.fn(),
      isHourlyModalOpen: false,
      setIsHourlyModalOpen: jest.fn(),
      selectedStream: null,
    };
    const { rerender } = render(
      <ChannelViewerTrendsSection
        viewerTrends={[{ date: "2026-12-26" } as never]}
        loading={false}
        channelId="c1"
        dialogs={dialogs as never}
      />
    );
    const fallback = screen.getByText("loading").parentElement?.parentElement;
    expect(fallback).toHaveClass("theme-card");
    expect(fallback).toHaveClass("h-[422px]");

    rerender(
      <ChannelViewerTrendsSection
        viewerTrends={null}
        loading={false}
        channelId="c1"
        dialogs={dialogs as never}
      />
    );
    // viewerTrends=null 為查詢失敗，顯示提示不消失；
    // dialog 本身仍靜默（無 dialog 元素）
    expect(screen.getByText("stats.sectionUnavailable")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  // chunk 失敗只掛該圖，錯誤卡與 fallback 同高/外觀
  it("chunk 失敗時 Message/Interaction 各自 466 錯誤卡、標題保留", () => {
    mockChunkFails = true;
    render(
      <ChannelChatSection
        t={t}
        messageStats={{ summary: {}, dailyBreakdown: [], interactionBreakdown: [] } as never}
      />
    );
    // 兩張錯誤卡同高 466，但共用 chunk 失敗只播報一次，
    // 只有第一張 role=alert（其餘仍在 a11y tree、按鈕可達）
    const cards = screen.getAllByText("streamer.charts.states.errorTitle");
    expect(cards).toHaveLength(2);
    cards.forEach((title) => {
      expect(title.parentElement).toHaveClass("h-[466px]");
      expect(title.parentElement).toHaveClass("rounded-xl");
    });
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByText("stats.chatAnalysis")).toBeInTheDocument();
  });

  it("chunk 失敗時 WatchTime h-80、GameStats theme-card 352、ViewerTrends theme-card 422 錯誤卡", () => {
    mockChunkFails = true;
    const { rerender } = render(
      <ChannelWatchTrend t={t} chartData={[]} timeRange="30" customRange={null} displayDays={30} />
    );
    expect(screen.getByRole("alert")).toHaveClass("h-80");

    rerender(<ChannelGameSection t={t} gameStats={[{ gameName: "g" } as never]} loading={false} />);
    expect(screen.getByRole("alert")).toHaveClass("theme-card");
    expect(screen.getByRole("alert")).toHaveClass("h-[352px]");

    const dialogs = {
      handleDayClick: jest.fn(),
      isDaySessionsOpen: false,
      setIsDaySessionsOpen: jest.fn(),
      daySessionsDate: null,
      daySessionsList: [],
      handleSelectSession: jest.fn(),
      isHourlyModalOpen: false,
      setIsHourlyModalOpen: jest.fn(),
      selectedStream: null,
    };
    rerender(
      <ChannelViewerTrendsSection
        viewerTrends={[{ date: "2026-12-26" } as never]}
        loading={false}
        channelId="c1"
        dialogs={dialogs as never}
      />
    );
    expect(screen.getByRole("alert")).toHaveClass("theme-card");
    expect(screen.getByRole("alert")).toHaveClass("h-[422px]");
  });

  // dialog 無條件掛載、closed 也載 chunk；失敗 closed 時靜默，
  // 使用者開 dialog 時才顯示可關閉的錯誤對話框（DialogPanel）
  it("dialog chunk 失敗：closed 靜默、open 顯示錯誤對話框且可關閉", () => {
    mockChunkFails = true;
    const setIsHourlyModalOpen = jest.fn();
    const dialogs = {
      handleDayClick: jest.fn(),
      isDaySessionsOpen: false,
      setIsDaySessionsOpen: jest.fn(),
      daySessionsDate: null,
      daySessionsList: [],
      handleSelectSession: jest.fn(),
      isHourlyModalOpen: false,
      setIsHourlyModalOpen,
      selectedStream: null,
    };
    const { rerender } = render(
      <ChannelViewerTrendsSection
        viewerTrends={null}
        loading={false}
        channelId="c1"
        dialogs={dialogs as never}
      />
    );
    // viewerTrends=null 為查詢失敗，顯示提示不消失；
    // dialog 本身仍靜默（無 dialog 元素）
    expect(screen.getByText("stats.sectionUnavailable")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    rerender(
      <ChannelViewerTrendsSection
        viewerTrends={null}
        loading={false}
        channelId="c1"
        dialogs={{ ...dialogs, isHourlyModalOpen: true } as never}
      />
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    // dialog 內錯誤卡不帶 role=alert（DialogPanel ariaLabel
    // 已是同一句文案），文案仍可見
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("streamer.charts.states.errorTitle")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "common.close" }));
    expect(setIsHourlyModalOpen).toHaveBeenCalledWith(false);
  });
});

describe("StreamHourlyDialog boundary key (ACB)", () => {
  it("一場失敗後換另一場 boundary 重置，同場不重置", () => {
    mockChunkFails = true;
    const base = {
      handleDayClick: jest.fn(),
      isDaySessionsOpen: false,
      setIsDaySessionsOpen: jest.fn(),
      daySessionsDate: null,
      daySessionsList: [],
      handleSelectSession: jest.fn(),
      isHourlyModalOpen: true,
      setIsHourlyModalOpen: jest.fn(),
    };
    const { rerender } = render(
      <ChannelViewerTrendsSection
        viewerTrends={null}
        loading={false}
        channelId="c1"
        dialogs={{ ...base, selectedStream: { sessionId: "s1", date: "2026-12-25" } } as never}
      />
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // chunk 恢復後同場仍卡錯誤（key 不變），換場才重置
    mockChunkFails = false;
    rerender(
      <ChannelViewerTrendsSection
        viewerTrends={null}
        loading={false}
        channelId="c1"
        dialogs={{ ...base, selectedStream: { sessionId: "s1", date: "2026-12-25" } } as never}
      />
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    rerender(
      <ChannelViewerTrendsSection
        viewerTrends={null}
        loading={false}
        channelId="c1"
        dialogs={{ ...base, selectedStream: { sessionId: "s2", date: "2026-12-26" } } as never}
      />
    );
    // 新場次 boundary 重置、dialog chunk 正常（mock loading null）
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // viewerTrends=null 為查詢失敗，顯示提示不消失；
    // dialog 本身仍靜默（無 dialog 元素）
    expect(screen.getByText("stats.sectionUnavailable")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  // messageStats/gameStats null（查詢失敗）顯示提示，
  // gameStats=[]（無資料）維持隱藏
  it("部分失敗區塊顯示提示而非消失 (AES)", () => {
    const { rerender } = render(<ChannelChatSection t={t} messageStats={null} />);
    expect(screen.getByText("stats.sectionUnavailable")).toBeInTheDocument();
    rerender(<ChannelGameSection t={t} gameStats={null} loading={false} />);
    expect(screen.getByText("stats.sectionUnavailable")).toBeInTheDocument();
    rerender(<ChannelGameSection t={t} gameStats={[]} loading={false} />);
    expect(screen.queryByText("stats.sectionUnavailable")).not.toBeInTheDocument();
  });
});

// 圖表標題須與實際查詢範圍一致：自訂範圍不能寫「過去 N 天」，
// 「全部」實際查過去 365 天照實寫，custom 未選範圍時查詢退回
// 過去 30 天、標題維持 pastDays。
describe("ChannelWatchTrend 標題範圍標示", () => {
  const tWithDays = (key: string, values?: Record<string, string | number | Date>) =>
    values ? `${key}:${values.days}` : key;
  const customRange = { startDate: new Date(2026, 0, 1), endDate: new Date(2026, 0, 8) };

  it("custom range heading says custom range with its day count", () => {
    render(
      <ChannelWatchTrend
        t={tWithDays}
        chartData={[]}
        timeRange="custom"
        customRange={customRange}
        displayDays={8}
      />
    );
    const heading = screen.getByRole("heading", { name: /stats\.watchTrend/ });
    expect(heading).toHaveTextContent("timeRange.customRange:8");
    expect(heading).not.toHaveTextContent("stats.pastDays");
  });

  it("custom without a chosen range falls back to past days", () => {
    render(
      <ChannelWatchTrend
        t={tWithDays}
        chartData={[]}
        timeRange="custom"
        customRange={null}
        displayDays={30}
      />
    );
    expect(screen.getByRole("heading", { name: /stats\.watchTrend/ })).toHaveTextContent(
      "stats.pastDays:30"
    );
  });

  it("all range heading states the actual 365 days queried", () => {
    render(
      <ChannelWatchTrend
        t={tWithDays}
        chartData={[]}
        timeRange="all"
        customRange={null}
        displayDays={365}
      />
    );
    const heading = screen.getByRole("heading", { name: /stats\.watchTrend/ });
    expect(heading).toHaveTextContent("stats.pastDays:365");
    expect(heading).not.toHaveTextContent("stats.allData");
  });
});
