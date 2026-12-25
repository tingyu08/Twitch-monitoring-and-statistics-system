import type { ReactElement } from "react";
import { render, screen } from "@testing-library/react";

// 第 6 輪審查 ABQ：mock next/dynamic 為「chunk 永遠不到」，一直渲染
// options.loading，鎖 channel 頁圖表 fallback 高度 class（拿掉
// loading 時 mock 回 null、斷言即紅；dialog 的 null fallback 無法以
// DOM 區分，由 eslint 守門鎖存在）。高度算式見各 dynamic 定義處註解。
jest.mock("next/dynamic", () => (_loader: unknown, options?: { loading?: () => unknown }) => {
  const PendingDynamic = () => (options?.loading ? (options.loading() as ReactElement) : null);
  return PendingDynamic;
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
    render(<ChannelWatchTrend t={t} chartData={[]} timeRange="30" displayDays={30} />);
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
    const { container, rerender } = render(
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
    expect(container).toBeEmptyDOMElement();
  });
});
