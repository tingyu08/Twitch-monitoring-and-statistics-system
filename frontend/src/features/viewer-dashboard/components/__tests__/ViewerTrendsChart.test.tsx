import { render, screen } from "@testing-library/react";

import { ViewerTrendsChart, type DailyViewerTrendPoint } from "../ViewerTrendsChart";
import type { ViewerTrendPoint } from "@/lib/api/viewer";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}));

jest.mock("@/components/charts/SafeResponsiveContainer", () => ({
  SafeResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

interface TooltipProps {
  formatter?: (value: unknown, name: string) => [string, string];
  labelFormatter?: (label: string, payload?: Array<{ payload: DailyViewerTrendPoint }>) => string;
}

const mockChartData: DailyViewerTrendPoint[][] = [];
const mockTooltipProps: TooltipProps[] = [];

jest.mock("recharts", () => ({
  LineChart: ({
    data,
    children,
  }: {
    data: DailyViewerTrendPoint[];
    children?: React.ReactNode;
  }) => {
    mockChartData.push(data);
    return <div>{children}</div>;
  },
  Line: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: (props: TooltipProps) => {
    mockTooltipProps.push(props);
    return null;
  },
  Legend: () => null,
}));

function stream(overrides: Partial<ViewerTrendPoint>): ViewerTrendPoint {
  return {
    date: "2026-12-29T12:00:00.000Z",
    title: "stream",
    hasViewerSamples: true,
    avgViewers: 10,
    peakViewers: 20,
    durationHours: 1,
    category: "game",
    ...overrides,
  };
}

function plottedDays(data: ViewerTrendPoint[]) {
  render(<ViewerTrendsChart data={data} />);
  return (mockChartData.at(-1) ?? []).map(({ date, avgViewers, peakViewers }) => ({
    date,
    avgViewers,
    peakViewers,
  }));
}

beforeEach(() => {
  mockChartData.length = 0;
  mockTooltipProps.length = 0;
});

describe("ViewerTrendsChart 日期口徑", () => {
  // jest 機器時區不固定（CI 是 UTC，本地日與 UTC 日相同會假綠），
  // 把本地日期分量釘成 UTC+8 才擋得住改回本地日分組
  beforeEach(() => {
    const taipei = (date: Date) => new Date(date.getTime() + 8 * 60 * 60 * 1000);
    jest.spyOn(Date.prototype, "getFullYear").mockImplementation(function (this: Date) {
      return taipei(this).getUTCFullYear();
    });
    jest.spyOn(Date.prototype, "getMonth").mockImplementation(function (this: Date) {
      return taipei(this).getUTCMonth();
    });
    jest.spyOn(Date.prototype, "getDate").mockImplementation(function (this: Date) {
      return taipei(this).getUTCDate();
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // 後端每日統計與日期範圍都是 UTC 日；台北 12/30 凌晨 1 點開的台
  // 在觀看時數圖屬於 12-29，這張圖必須畫在同一天
  it("groups a stream started at 1 AM Taipei time under its UTC day", () => {
    const days = plottedDays([
      stream({ date: "2026-12-29T12:00:00.000Z", avgViewers: 10, peakViewers: 20 }),
      stream({ date: "2026-12-29T17:00:00.000Z", avgViewers: 30, peakViewers: 50 }),
      stream({ date: "2026-12-30T00:00:00.000Z", avgViewers: 5, peakViewers: 6 }),
    ]);

    expect(days).toEqual([
      { date: "2026-12-29", avgViewers: 20, peakViewers: 50 },
      { date: "2026-12-30", avgViewers: 5, peakViewers: 6 },
    ]);
  });

  it("labels tooltip days as UTC", () => {
    render(<ViewerTrendsChart data={[stream({ title: "Solo" })]} />);
    const day = 'charts.utcDate:{"date":"2026-12-29"}';
    const { labelFormatter } = mockTooltipProps.at(-1)!;
    const solo = mockChartData.at(-1)![0]!;
    const twoStreams = { ...solo, sessions: [stream({}), stream({})] };

    expect(labelFormatter?.("2026-12-29", [{ payload: solo }])).toBe(`${day} - Solo`);
    expect(labelFormatter?.("2026-12-29", [{ payload: twoStreams }])).toBe(
      `${day} (charts.sessionCount:{"count":2})`
    );
    expect(labelFormatter?.("2026-12-29", [])).toBe(day);
  });
});

describe("ViewerTrendsChart 平均觀眾", () => {
  it("weights average viewers by duration", () => {
    expect(
      plottedDays([
        stream({ avgViewers: 100, peakViewers: 120, durationHours: 3 }),
        stream({ avgViewers: 20, peakViewers: 300, durationHours: 1 }),
      ])
    ).toEqual([{ date: "2026-12-29", avgViewers: 80, peakViewers: 300 }]);
  });

  // 不到 3 分鐘的直播 durationHours 四捨五入成 0，權重總和為 0
  it("uses the plain average when every stream that day rounds to 0 hours", () => {
    expect(
      plottedDays([
        stream({ avgViewers: 40, peakViewers: 45, durationHours: 0 }),
        stream({ avgViewers: 61, peakViewers: 70, durationHours: 0 }),
      ])
    ).toEqual([{ date: "2026-12-29", avgViewers: 51, peakViewers: 70 }]);
  });

  it("leaves a gap and says why when no stream that day was sampled", () => {
    const unsampled = { hasViewerSamples: false, avgViewers: 0, peakViewers: 0, durationHours: 0 };
    expect(
      plottedDays([
        stream({ ...unsampled, date: "2026-12-28T12:00:00.000Z" }),
        stream({ avgViewers: 15, peakViewers: 18 }),
      ])
    ).toEqual([
      { date: "2026-12-28", avgViewers: null, peakViewers: null },
      { date: "2026-12-29", avgViewers: 15, peakViewers: 18 },
    ]);
    expect(screen.getByText('charts.unsampledStreams:{"count":1}')).toBeInTheDocument();

    const { formatter } = mockTooltipProps.at(-1)!;
    expect(formatter?.(null, "avgViewers")).toEqual(["charts.notSampled", "charts.avgViewers"]);
    expect(formatter?.(1500, "peakViewers")).toEqual([
      (1500).toLocaleString(),
      "charts.peakViewers",
    ]);
  });

  // 佔位的 0 拿去加權會把當天平均拉低
  it("keeps unsampled streams out of that day's average", () => {
    expect(
      plottedDays([
        stream({ avgViewers: 90, peakViewers: 95, durationHours: 1 }),
        stream({ hasViewerSamples: false, avgViewers: 0, peakViewers: 0, durationHours: 2 }),
      ])
    ).toEqual([{ date: "2026-12-29", avgViewers: 90, peakViewers: 95 }]);
  });

  // 真的 0 人與舊後端（沒有 hasViewerSamples 欄位）都照實畫 0，不標無採樣
  it("still plots a real 0 and treats a missing flag as sampled", () => {
    const { hasViewerSamples: _omit, ...legacy } = stream({
      date: "2026-12-28T12:00:00.000Z",
      avgViewers: 0,
      peakViewers: 0,
    });
    expect(plottedDays([legacy, stream({ avgViewers: 0, peakViewers: 0 })])).toEqual([
      { date: "2026-12-28", avgViewers: 0, peakViewers: 0 },
      { date: "2026-12-29", avgViewers: 0, peakViewers: 0 },
    ]);
    expect(screen.queryByText(/charts\.unsampledStreams/)).not.toBeInTheDocument();
  });
});
