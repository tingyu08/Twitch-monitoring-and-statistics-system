import { render, screen } from "@testing-library/react";

import { MessageTrendChart } from "../MessageTrendChart";
import { ViewerTrendsChart } from "../ViewerTrendsChart";
import { WatchTimeTrendChart } from "../WatchTimeTrendChart";

jest.mock("@/components/charts/SafeResponsiveContainer", () => ({
  SafeResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

// ACH：軸字原寫死 #9ca3af/#888888 雙主題皆未達 AA，改容器色＋
// currentColor；Legend 文字原由 recharts 以系列色 inline 上色，
// formatter 須包 span 自帶淺/深 token。mock 暴露 tick/stroke/formatter。
jest.mock("recharts", () => {
  const Axis = ({
    tick,
    stroke,
    className,
  }: {
    tick?: { fill?: string };
    stroke?: string;
    className?: string;
  }) => (
    <div
      data-testid="axis"
      data-tick-fill={tick?.fill ?? ""}
      data-stroke={stroke ?? ""}
      className={className}
    />
  );
  return {
    LineChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    BarChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    Line: () => null,
    Bar: () => null,
    XAxis: Axis,
    YAxis: Axis,
    CartesianGrid: () => null,
    Tooltip: ({ itemStyle }: { itemStyle?: { color?: string } }) => (
      <div data-testid="tooltip" data-item-color={itemStyle?.color ?? ""} />
    ),
    Legend: ({ formatter }: { formatter?: (value: string) => React.ReactNode }) => (
      <div data-testid="legend">{formatter?.("avgViewers")}</div>
    ),
  };
});

function expectAxesCurrentColor(container: HTMLElement) {
  const axes = screen.getAllByTestId("axis");
  expect(axes.length).toBeGreaterThan(0);
  for (const axis of axes) {
    expect(axis.getAttribute("data-tick-fill")).toBe("currentColor");
  }
  expect(container.innerHTML).not.toContain("#9ca3af");
  expect(container.innerHTML).not.toContain("#888888");
}

describe("圖表軸字/圖例對比（ACH）", () => {
  it("WatchTimeTrendChart 軸走 currentColor＋容器階、圖例 span 自帶色", () => {
    const { container } = render(
      <WatchTimeTrendChart data={[{ date: "2026-01-01", watchHours: 1 }]} />
    );
    expectAxesCurrentColor(container);
    for (const axis of screen.getAllByTestId("axis")) {
      expect(axis).toHaveClass("text-gray-600", "dark:text-gray-300");
    }
    expect(screen.getByText("avgViewers")).toHaveClass("text-gray-600", "dark:text-gray-300");
  });

  it("ViewerTrendsChart 容器色、軸 currentColor、圖例 span、tooltip itemStyle", () => {
    const { container } = render(
      <ViewerTrendsChart
        data={[{ date: "2026-01-01", avgViewers: 1, peakViewers: 2, durationHours: 1 } as never]}
      />
    );
    expectAxesCurrentColor(container);
    expect(container.querySelector(".text-gray-600")).not.toBeNull();
    expect(screen.getByText("charts.avgViewers")).toHaveClass(
      "text-gray-600",
      "dark:text-gray-300"
    );
    expect(screen.getByTestId("tooltip")).toHaveAttribute("data-item-color", "#fff");
  });

  it("MessageTrendChart 軸 currentColor、圖例 span、tooltip 深字", () => {
    const { container } = render(
      <MessageTrendChart
        data={[{ date: "2026-01-01", chatMessages: 1, subscriptions: 0, cheers: 0 } as never]}
      />
    );
    expectAxesCurrentColor(container);
    expect(screen.getByText("avgViewers")).toHaveClass("text-gray-600", "dark:text-gray-300");
    expect(screen.getByTestId("tooltip")).toHaveAttribute("data-item-color", "#1e293b");
    // bg-card 卡片補 border-border（原 border 預設 currentColor）
    expect(container.querySelector(".bg-card")).toHaveClass("border-border");
  });
});
