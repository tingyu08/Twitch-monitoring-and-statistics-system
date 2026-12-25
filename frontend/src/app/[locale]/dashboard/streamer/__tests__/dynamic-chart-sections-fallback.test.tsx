import type { ReactElement } from "react";
import { render, screen } from "@testing-library/react";

// 第 6 輪審查 ABQ：mock next/dynamic 為「chunk 永遠不到」，一直渲染
// options.loading，鎖三圖 fallback 與資料載入狀態的高度 class
// （拿掉 loading 時 mock 回 null、斷言即紅）。高度算式見
// StreamerChartSections 各 dynamic 定義處註解。
jest.mock("next/dynamic", () => (_loader: unknown, options?: { loading?: () => unknown }) => {
  const PendingDynamic = () => (options?.loading ? (options.loading() as ReactElement) : null);
  return PendingDynamic;
});

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

import {
  StreamerHeatmapSection,
  StreamerSubscriptionSection,
  StreamerTimeSeriesSection,
} from "../StreamerChartSections";

const t = (key: string) => key;

describe("ABQ dynamic chart fallback（StreamerChartSections）", () => {
  it("TimeSeries fallback 高 300", () => {
    render(
      <StreamerTimeSeriesSection
        t={t}
        chartRange="30d"
        granularity="day"
        onGranularityChange={jest.fn()}
        bootstrapLoaded
        timeSeries={
          {
            data: [{ date: "2026-12-26" }],
            isLoading: false,
            error: null,
            refresh: jest.fn(),
          } as never
        }
      />
    );
    expect(screen.getByText("loading").parentElement?.parentElement).toHaveClass("h-[300px]");
  });

  it("Heatmap fallback 與資料載入狀態同高 320", () => {
    const { rerender } = render(
      <StreamerHeatmapSection
        t={t}
        chartRange="30d"
        bootstrapLoaded
        heatmap={
          { data: [{ dayOfWeek: 0 }], isLoading: false, error: null, refresh: jest.fn() } as never
        }
      />
    );
    expect(screen.getByText("loading").parentElement?.parentElement).toHaveClass("h-[320px]");

    rerender(
      <StreamerHeatmapSection
        t={t}
        chartRange="30d"
        bootstrapLoaded
        heatmap={{ data: [], isLoading: true, error: null, refresh: jest.fn() } as never}
      />
    );
    expect(screen.getByText("loadingCharts").parentElement?.parentElement).toHaveClass("h-[320px]");
  });

  it("SubscriptionTrend fallback 與資料載入狀態同高（364/348/332 響應式）", () => {
    const base = {
      data: [{ date: "2026-12-26" }],
      error: null,
      refresh: jest.fn(),
      isEstimated: false,
      currentDataDays: 30,
      minDataDays: 7,
    };
    const { rerender } = render(
      <StreamerSubscriptionSection
        t={t}
        chartRange="30d"
        bootstrapLoaded
        subscriptionTrend={{ ...base, isLoading: false } as never}
      />
    );
    const fallback = screen.getByText("loading").parentElement?.parentElement;
    expect(fallback).toHaveClass("h-[364px]");
    expect(fallback).toHaveClass("sm:h-[348px]");
    expect(fallback).toHaveClass("lg:h-[332px]");

    rerender(
      <StreamerSubscriptionSection
        t={t}
        chartRange="30d"
        bootstrapLoaded
        subscriptionTrend={{ ...base, data: [], isLoading: true } as never}
      />
    );
    const loading = screen.getByText("loadingCharts").parentElement?.parentElement;
    expect(loading).toHaveClass("h-[364px]");
    expect(loading).toHaveClass("lg:h-[332px]");
  });
});
