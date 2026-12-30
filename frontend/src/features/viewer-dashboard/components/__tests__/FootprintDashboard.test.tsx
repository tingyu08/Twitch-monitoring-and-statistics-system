import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FootprintDashboard, toMobileLayout } from "../FootprintDashboard";
import { resetDashboardLayout, saveDashboardLayout } from "@/lib/api/dashboard-layout";
import type { LifetimeStatsResponse } from "@/lib/api/lifetime-stats";

interface LayoutItem {
  i: string;
  x: number;
  y: number;
  w: number;
  h: number;
  minW?: number;
  minH?: number;
}

interface GridLayoutProps {
  children: React.ReactNode;
  layout: LayoutItem[];
  width: number;
  cols: number;
  rowHeight: number;
  margin: [number, number];
  compactType: string;
  draggableHandle: string;
  className: string;
  isDraggable: boolean;
  isResizable: boolean;
  onLayoutChange: (layout: unknown) => void;
}

function emptyGridLayoutProps(): GridLayoutProps {
  return {
    children: null,
    layout: [],
    width: 0,
    cols: 0,
    rowHeight: 0,
    margin: [0, 0],
    compactType: "",
    draggableHandle: "",
    className: "",
    isDraggable: false,
    isResizable: false,
    onLayoutChange: () => undefined,
  };
}
const gridLayoutPropsRef: { current: GridLayoutProps } = {
  current: emptyGridLayoutProps(),
};
const gridRenderCountRef = { current: 0 };
const cardPropsRef: { current: Record<string, Record<string, unknown>> } = { current: {} };
const resizeObserverState = {
  instances: 0,
  observed: [] as unknown[],
  disconnects: 0,
};

// 全域 next-intl mock 的 t 每次 render 都是新函式，會讓 saveLayout
// 每 render 重建、cleanup 每 render flush，卸載 flush 測不出來；本檔改
// namespace 快取的穩定 t，並把 values.channel 輸出到文字驗標題 fallback。
jest.mock("next-intl", () => {
  const cache = new Map<string, unknown>();
  return {
    useTranslations: (namespace?: string) => {
      const cacheKey = namespace ?? "";
      if (!cache.has(cacheKey)) {
        cache.set(cacheKey, (key: string, values?: Record<string, unknown>) => {
          const fullKey = namespace ? `${namespace}.${key}` : key;
          return values?.channel ? `${fullKey}:${String(values.channel)}` : fullKey;
        });
      }
      return cache.get(cacheKey);
    },
  };
});
const mockSaveDashboardLayout = saveDashboardLayout as jest.MockedFunction<
  typeof saveDashboardLayout
>;
const mockResetDashboardLayout = resetDashboardLayout as jest.MockedFunction<
  typeof resetDashboardLayout
>;
const mockDebounceCancel = jest.fn();
const mockDebounceFlush = jest.fn().mockResolvedValue(undefined);

jest.mock("lodash.debounce", () => {
  return <A extends unknown[], R>(fn: (...args: A) => R) => {
    const debounced = (...args: A) => fn(...args);
    debounced.cancel = mockDebounceCancel;
    debounced.flush = mockDebounceFlush;
    return debounced;
  };
});

const mockToastError = jest.fn();
jest.mock("sonner", () => ({
  toast: { error: (...args: unknown[]) => mockToastError(...args) },
}));

jest.mock("@/lib/api/dashboard-layout", () => ({
  saveDashboardLayout: jest.fn(),
  resetDashboardLayout: jest.fn(),
}));

jest.mock("react-grid-layout/legacy", () => ({
  __esModule: true,
  default: (props: GridLayoutProps) => {
    gridLayoutPropsRef.current = props;
    gridRenderCountRef.current += 1;
    return (
      <div data-testid="grid-layout">
        <button onClick={() => props.onLayoutChange("invalid")}>invalid-layout</button>
        <button
          onClick={() =>
            props.onLayoutChange([
              { i: "total-watch-time", x: 1, y: 1, w: 3, h: 1 },
              { i: "bad", x: "oops" },
            ])
          }
        >
          change-layout
        </button>
        {props.children}
      </div>
    );
  },
}));

jest.mock("../cards/TotalWatchTimeCard", () => ({
  TotalWatchTimeCard: (props: Record<string, unknown>) => {
    cardPropsRef.current.TotalWatchTimeCard = props;
    return <div>WatchTimeCard</div>;
  },
}));
jest.mock("../cards/TotalMessagesCard", () => ({
  TotalMessagesCard: (props: Record<string, unknown>) => {
    cardPropsRef.current.TotalMessagesCard = props;
    return <div>MessagesCard</div>;
  },
}));
jest.mock("../cards/TrackingDaysCard", () => ({
  TrackingDaysCard: (props: Record<string, unknown>) => {
    cardPropsRef.current.TrackingDaysCard = props;
    return <div>TrackingDaysCard</div>;
  },
}));
jest.mock("../cards/StreakCard", () => ({
  StreakCard: (props: Record<string, unknown>) => {
    cardPropsRef.current.StreakCard = props;
    return <div>StreakCard</div>;
  },
}));
jest.mock("../cards/RadarChartCard", () => ({
  RadarChartCard: (props: Record<string, unknown>) => {
    cardPropsRef.current.RadarChartCard = props;
    return <div>RadarChartCard</div>;
  },
}));
jest.mock("../cards/BadgesCard", () => ({
  BadgesCard: (props: Record<string, unknown>) => {
    cardPropsRef.current.BadgesCard = props;
    return <div>BadgesCard</div>;
  },
}));
jest.mock("../cards/MostActiveMonthCard", () => ({
  MostActiveMonthCard: (props: Record<string, unknown>) => {
    cardPropsRef.current.MostActiveMonthCard = props;
    return <div>MostActiveMonthCard</div>;
  },
}));
jest.mock("../cards/RankingCard", () => ({
  RankingCard: (props: Record<string, unknown>) => {
    cardPropsRef.current.RankingCard = props;
    return <div>RankingCard</div>;
  },
}));
jest.mock("../cards/AvgSessionCard", () => ({
  AvgSessionCard: (props: Record<string, unknown>) => {
    cardPropsRef.current.AvgSessionCard = props;
    return <div>AvgSessionCard</div>;
  },
}));

const mockStats: LifetimeStatsResponse = {
  channelId: "c1",
  channelName: "test-channel",
  channelDisplayName: "Test Channel",
  hiddenSections: [],
  lifetimeStats: {
    watchTime: {
      totalMinutes: 100,
      totalHours: 1,
      avgSessionMinutes: 30,
      firstWatchedAt: null,
      lastWatchedAt: null,
    },
    messages: {
      totalMessages: 50,
      chatMessages: 40,
      subscriptions: 0,
      cheers: 0,
      totalBits: 0,
    },
    loyalty: { trackingDays: 10, longestStreakDays: 2, currentStreakDays: 1 },
    activity: {
      activeDaysLast30: 5,
      activeDaysLast90: 8,
      mostActiveMonth: "2025-01",
      mostActiveMonthCount: 10,
    },
    rankings: { watchTimePercentile: 90, messagePercentile: 80 },
  },
  badges: [],
  radarScores: {
    watchTime: 1,
    interaction: 2,
    loyalty: 3,
    activity: 4,
    community: 5,
    contribution: 6,
  },
};

describe("FootprintDashboard", () => {
  let resizeObserverCallback: ((entries: { contentRect: { width: number } }[]) => void) | null =
    null;

  let containerStub: { offsetWidth: number };

  beforeEach(() => {
    jest.clearAllMocks();
    gridLayoutPropsRef.current = emptyGridLayoutProps();
    gridRenderCountRef.current = 0;
    cardPropsRef.current = {};
    resizeObserverCallback = null;
    resizeObserverState.instances = 0;
    resizeObserverState.observed = [];
    resizeObserverState.disconnects = 0;
    containerStub = { offsetWidth: 640 };
    mockSaveDashboardLayout.mockResolvedValue(undefined);
    mockResetDashboardLayout.mockResolvedValue(undefined);
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    window.confirm = jest.fn(() => true);

    global.ResizeObserver = class ResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resizeObserverCallback = callback as unknown as typeof resizeObserverCallback;
        resizeObserverState.instances += 1;
      }
      observe(target: unknown) {
        resizeObserverState.observed.push(target);
      }
      unobserve() {}
      disconnect() {
        resizeObserverState.disconnects += 1;
      }
    } as unknown as typeof ResizeObserver;

    const originalGetElementById = document.getElementById.bind(document);
    jest.spyOn(document, "getElementById").mockImplementation((id: string) => {
      if (id === "dashboard-container") {
        return containerStub as HTMLElement;
      }
      return originalGetElementById(id);
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("renders cards and uses initial layout when provided", () => {
    render(
      <FootprintDashboard
        stats={mockStats}
        channelId="c1"
        initialLayout={[{ i: "total-watch-time", x: 9, y: 9, w: 2, h: 2 }]}
      />
    );

    expect(screen.getByText("WatchTimeCard")).toBeInTheDocument();
    expect(screen.getByText("MessagesCard")).toBeInTheDocument();
    expect(screen.getByText("footprint.yourFootprint:Test Channel")).toBeInTheDocument();
    // 漸層標題 purple-400→pink-400 淺底約 2.7:1，改 -600 階
    expect(screen.getByText("footprint.yourFootprint:Test Channel")).toHaveClass(
      "from-purple-600",
      "to-pink-600",
      "dark:from-purple-400",
      "dark:to-pink-400"
    );
    // 頻道名沒有空格可斷行，標題不能從中斷開就會撐寬手機整頁
    expect(screen.getByRole("heading", { level: 2 })).toHaveClass("wrap-anywhere");
    expect(gridLayoutPropsRef.current.layout).toEqual([
      { i: "total-watch-time", x: 9, y: 9, w: 2, h: 2 },
    ]);
    expect(gridLayoutPropsRef.current.width).toBe(640);
    expect(gridLayoutPropsRef.current.isDraggable).toBe(true);
  });

  it("falls back to default layout and channel name when optional values are missing", () => {
    render(
      <FootprintDashboard
        stats={{ ...mockStats, channelDisplayName: "", channelName: "fallback-name" }}
        channelId="c1"
        initialLayout={[]}
      />
    );

    expect(screen.getByText("footprint.yourFootprint:fallback-name")).toBeInTheDocument();
    expect(gridLayoutPropsRef.current.layout).toEqual(
      expect.arrayContaining([{ i: "total-watch-time", x: 0, y: 0, w: 3, h: 1, minW: 2, minH: 1 }])
    );
  });

  it("updates viewport on resize observer and toggles drag behavior", () => {
    Object.defineProperty(window, "innerWidth", { value: 700, configurable: true });
    render(<FootprintDashboard stats={mockStats} channelId="c1" />);

    act(() => {
      resizeObserverCallback?.([{ contentRect: { width: 500 } }]);
    });

    expect(gridLayoutPropsRef.current.width).toBe(500);
    expect(gridLayoutPropsRef.current.isDraggable).toBe(false);
    expect(gridLayoutPropsRef.current.isResizable).toBe(false);

    act(() => {
      resizeObserverCallback?.([{ contentRect: { width: 500 } }]);
    });

    expect(gridLayoutPropsRef.current.width).toBe(500);
    expect(gridLayoutPropsRef.current.isDraggable).toBe(false);
  });

  // 手機改單欄堆疊（cols=1），且單欄版面變化不存檔覆蓋桌機佈局
  it("uses single-column layout on mobile and does not save it (VA)", () => {
    Object.defineProperty(window, "innerWidth", { value: 360, configurable: true });
    render(<FootprintDashboard stats={mockStats} channelId="c1" />);

    expect(gridLayoutPropsRef.current.cols).toBe(1);
    const mobileLayout = gridLayoutPropsRef.current.layout;
    expect(mobileLayout).toHaveLength(9);
    expect(mobileLayout.every((item) => item.x === 0 && item.w === 1)).toBe(true);
    expect(mobileLayout.every((item) => item.minW === undefined)).toBe(true);
    // 依桌機 y、x 順序堆疊，y 累加高度不重疊
    expect(mobileLayout.map((item) => item.i)).toEqual([
      "total-watch-time",
      "total-messages",
      "tracking-days",
      "streak",
      "radar-chart",
      "badges",
      "most-active-month",
      "ranking",
      "avg-session",
    ]);
    expect(mobileLayout.map((item) => item.y)).toEqual([0, 1, 2, 3, 4, 7, 10, 11, 12]);

    act(() => {
      gridLayoutPropsRef.current.onLayoutChange(mobileLayout);
    });
    expect(mockSaveDashboardLayout).not.toHaveBeenCalled();
  });

  it("ignores zero-width resize entries and missing container resize handling", () => {
    jest.spyOn(document, "getElementById").mockReturnValue(null);
    render(<FootprintDashboard stats={mockStats} channelId="c1" />);
    expect(resizeObserverCallback).not.toBeNull();

    act(() => {
      resizeObserverCallback?.([{ contentRect: { width: 0 } }]);
      window.dispatchEvent(new Event("resize"));
    });

    expect(gridLayoutPropsRef.current.width).toBe(1200);
  });

  it("ignores invalid layouts and saves cleaned valid layouts", async () => {
    const user = userEvent.setup();
    render(<FootprintDashboard stats={mockStats} channelId="c1" />);

    await user.click(screen.getByRole("button", { name: "invalid-layout" }));
    expect(mockSaveDashboardLayout).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "change-layout" }));

    await waitFor(() => {
      expect(mockSaveDashboardLayout).toHaveBeenCalledWith("c1", [
        {
          i: "total-watch-time",
          x: 1,
          y: 1,
          w: 3,
          h: 1,
          minW: undefined,
          maxW: undefined,
          minH: undefined,
          maxH: undefined,
        },
      ]);
    });
  });

  it("skips saving empty or unchanged layouts", async () => {
    const user = userEvent.setup();
    render(
      <FootprintDashboard
        stats={mockStats}
        channelId="c1"
        initialLayout={[{ i: "total-watch-time", x: 0, y: 0, w: 3, h: 1 }]}
      />
    );

    act(() => {
      gridLayoutPropsRef.current.onLayoutChange([
        { i: "total-watch-time", x: 0, y: 0, w: 3, h: 1 },
      ]);
    });
    expect(mockSaveDashboardLayout).not.toHaveBeenCalled();

    act(() => {
      gridLayoutPropsRef.current.onLayoutChange([null, "bad"]);
    });
    expect(mockSaveDashboardLayout).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "change-layout" }));
    expect(mockSaveDashboardLayout).toHaveBeenCalledTimes(1);
  });

  it("logs save failures and toasts", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockSaveDashboardLayout.mockRejectedValueOnce(new Error("save failed"));

    render(<FootprintDashboard stats={mockStats} channelId="c1" />);

    act(() => {
      gridLayoutPropsRef.current.onLayoutChange([
        { i: "total-watch-time", x: 2, y: 2, w: 3, h: 1 },
      ]);
    });

    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith("Failed to save layout", expect.any(Error));
    });
    expect(mockToastError).toHaveBeenCalledWith("footprint.saveLayoutError", {
      id: "footprint-save-error",
    });
  });

  it("resets layout when confirmed and logs reset failures", async () => {
    const user = userEvent.setup();
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    render(<FootprintDashboard stats={mockStats} channelId="c1" />);

    await user.click(screen.getByRole("button", { name: "footprint.resetLayout" }));
    await waitFor(() => {
      expect(mockResetDashboardLayout).toHaveBeenCalledWith("c1");
    });

    (window.confirm as jest.Mock).mockReturnValueOnce(false);
    await user.click(screen.getByRole("button", { name: "footprint.resetLayout" }));
    expect(mockResetDashboardLayout).toHaveBeenCalledTimes(1);

    mockResetDashboardLayout.mockRejectedValueOnce(new Error("reset failed"));
    (window.confirm as jest.Mock).mockReturnValueOnce(true);
    await user.click(screen.getByRole("button", { name: "footprint.resetLayout" }));
    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith("Failed to reset layout", expect.any(Error));
    });
    expect(mockToastError).toHaveBeenCalledWith("footprint.resetLayoutError");
  });

  it("flushes pending debounced saves on unmount", () => {
    const { unmount } = render(<FootprintDashboard stats={mockStats} channelId="c1" />);
    expect(mockDebounceFlush).not.toHaveBeenCalled();

    unmount();

    expect(mockDebounceFlush).toHaveBeenCalledTimes(1);
  });

  // 特徵測試：拆分前先鎖住卡片 props 對應（fixture 各值互異，對調會紅）
  it("passes distinct stats fields to each card", () => {
    const stats: LifetimeStatsResponse = {
      ...mockStats,
      lifetimeStats: {
        watchTime: {
          totalMinutes: 101,
          totalHours: 2,
          avgSessionMinutes: 33,
          firstWatchedAt: "2024-01-02T00:00:00.000Z",
          lastWatchedAt: "2025-03-04T00:00:00.000Z",
        },
        messages: {
          totalMessages: 51,
          chatMessages: 41,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
        loyalty: { trackingDays: 11, longestStreakDays: 7, currentStreakDays: 3 },
        activity: {
          activeDaysLast30: 5,
          activeDaysLast90: 8,
          mostActiveMonth: "2025-02",
          mostActiveMonthCount: 13,
        },
        rankings: { watchTimePercentile: 91, messagePercentile: 82 },
      },
      badges: [{ id: "b1" }] as LifetimeStatsResponse["badges"],
      radarScores: {
        watchTime: 11,
        interaction: 22,
        loyalty: 33,
        activity: 44,
        community: 55,
        contribution: 66,
      },
    };
    render(<FootprintDashboard stats={stats} channelId="c1" />);

    expect(cardPropsRef.current.TotalWatchTimeCard).toEqual({ minutes: 101 });
    expect(cardPropsRef.current.TotalMessagesCard).toEqual({
      count: 51,
      chatCount: 41,
      hideChatRatio: false,
    });
    expect(cardPropsRef.current.TrackingDaysCard).toEqual({
      days: 11,
      startDate: "2024-01-02T00:00:00.000Z",
    });
    expect(cardPropsRef.current.StreakCard).toEqual({ current: 3, longest: 7 });
    expect(cardPropsRef.current.RadarChartCard).toEqual({ scores: stats.radarScores });
    expect(cardPropsRef.current.BadgesCard).toEqual({ badges: stats.badges });
    expect(cardPropsRef.current.MostActiveMonthCard).toEqual({ month: "2025-02", count: 13 });
    expect(cardPropsRef.current.RankingCard).toEqual({ watchPercentile: 91, msgPercentile: 82 });
    expect(cardPropsRef.current.AvgSessionCard).toEqual({ minutes: 33 });
  });

  it("passes grid configuration and card keys in default layout order", () => {
    render(<FootprintDashboard stats={mockStats} channelId="c1" />);

    const props = gridLayoutPropsRef.current;
    expect(props.className).toBe("layout");
    expect(props.cols).toBe(12);
    // 再矮，平板折行的最後一行會掉出卡片（實際位置由
    // e2e/viewer-footprint.spec.ts 驗證）
    expect(props.rowHeight).toBe(132);
    expect(props.margin).toEqual([16, 16]);
    expect(props.compactType).toBe("vertical");
    expect(props.draggableHandle).toBe(".drag-handle");
    const childKeys = React.Children.map(
      props.children,
      (child) => (child as React.ReactElement).key
    );
    expect(childKeys).toEqual(props.layout.map((item) => item.i));
    // 鍵盤移動靠 data-card-id 認卡片，寫錯會移到別張或毫無反應
    const cardIds = React.Children.map(
      props.children,
      (child) => (child as React.ReactElement<{ "data-card-id"?: string }>).props["data-card-id"]
    );
    expect(cardIds).toEqual(childKeys);
  });

  it("observes the dashboard container element", () => {
    render(<FootprintDashboard stats={mockStats} channelId="c1" />);

    expect(resizeObserverState.observed).toEqual([containerStub]);
  });

  it("observes the real container that wraps the grid", () => {
    (document.getElementById as jest.Mock).mockRestore();
    render(<FootprintDashboard stats={mockStats} channelId="c1" />);

    expect(resizeObserverState.observed).toHaveLength(1);
    const observed = resizeObserverState.observed[0] as HTMLElement;
    expect(observed.id).toBe("dashboard-container");
    expect(observed.contains(screen.getByTestId("grid-layout"))).toBe(true);
  });

  it("keeps one ResizeObserver across rerenders and bails out on same size", () => {
    const { rerender } = render(<FootprintDashboard stats={mockStats} channelId="c1" />);
    rerender(<FootprintDashboard stats={mockStats} channelId="c1" />);

    expect(resizeObserverState.instances).toBe(1);
    expect(resizeObserverState.disconnects).toBe(0);

    const rendersBefore = gridRenderCountRef.current;
    act(() => {
      resizeObserverCallback?.([{ contentRect: { width: 640 } }]);
    });
    expect(gridRenderCountRef.current).toBe(rendersBefore);
  });

  it("updates width on window resize and stops listening after unmount", () => {
    const { unmount } = render(<FootprintDashboard stats={mockStats} channelId="c1" />);

    containerStub.offsetWidth = 800;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(gridLayoutPropsRef.current.width).toBe(800);

    unmount();
    expect(resizeObserverState.disconnects).toBe(1);
    (document.getElementById as jest.Mock).mockClear();
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(document.getElementById).not.toHaveBeenCalledWith("dashboard-container");
  });

  it("flips draggable at the 768 breakpoint and restores desktop layout", () => {
    Object.defineProperty(window, "innerWidth", { value: 767, configurable: true });
    render(<FootprintDashboard stats={mockStats} channelId="c1" />);
    expect(gridLayoutPropsRef.current.isDraggable).toBe(false);
    expect(gridLayoutPropsRef.current.cols).toBe(1);

    act(() => {
      gridLayoutPropsRef.current.onLayoutChange([
        { i: "total-watch-time", x: 0, y: 5, w: 1, h: 1 },
      ]);
    });

    Object.defineProperty(window, "innerWidth", { value: 768, configurable: true });
    act(() => {
      resizeObserverCallback?.([{ contentRect: { width: 640 } }]);
    });
    expect(gridLayoutPropsRef.current.isDraggable).toBe(true);
    expect(gridLayoutPropsRef.current.cols).toBe(12);
    expect(gridLayoutPropsRef.current.layout).toEqual(
      expect.arrayContaining([{ i: "total-watch-time", x: 0, y: 0, w: 3, h: 1, minW: 2, minH: 1 }])
    );
    expect(mockSaveDashboardLayout).not.toHaveBeenCalled();
  });

  it("waits for flush before resetting and restores the default layout", async () => {
    const user = userEvent.setup();
    let resolveFlush: () => void = () => {};
    mockDebounceFlush.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFlush = resolve;
        })
    );
    render(
      <FootprintDashboard
        stats={mockStats}
        channelId="c1"
        initialLayout={[{ i: "total-watch-time", x: 9, y: 9, w: 2, h: 2 }]}
      />
    );

    await user.click(screen.getByRole("button", { name: "footprint.resetLayout" }));
    expect(window.confirm).toHaveBeenCalledWith("footprint.confirmReset");
    expect(mockResetDashboardLayout).not.toHaveBeenCalled();

    await act(async () => {
      resolveFlush();
    });
    await waitFor(() => {
      expect(mockResetDashboardLayout).toHaveBeenCalledWith("c1");
    });
    const flushOrder = mockDebounceFlush.mock.invocationCallOrder[0];
    const cancelOrder = mockDebounceCancel.mock.invocationCallOrder[0];
    const resetOrder = mockResetDashboardLayout.mock.invocationCallOrder[0];
    expect(flushOrder).toBeLessThan(cancelOrder!);
    expect(cancelOrder).toBeLessThan(resetOrder!);
    expect(gridLayoutPropsRef.current.layout).toHaveLength(9);
    expect(gridLayoutPropsRef.current.layout[0]).toEqual({
      i: "total-watch-time",
      x: 0,
      y: 0,
      w: 3,
      h: 1,
      minW: 2,
      minH: 1,
    });
  });

  it("keeps the current layout when reset fails", async () => {
    const user = userEvent.setup();
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockResetDashboardLayout.mockRejectedValueOnce(new Error("reset failed"));
    render(
      <FootprintDashboard
        stats={mockStats}
        channelId="c1"
        initialLayout={[{ i: "total-watch-time", x: 9, y: 9, w: 2, h: 2 }]}
      />
    );

    await user.click(screen.getByRole("button", { name: "footprint.resetLayout" }));
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith("footprint.resetLayoutError");
    });
    expect(gridLayoutPropsRef.current.layout).toEqual([
      { i: "total-watch-time", x: 9, y: 9, w: 2, h: 2 },
    ]);
  });

  it("strips extra fields from saved and rendered layouts, keeps min/max", async () => {
    render(<FootprintDashboard stats={mockStats} channelId="c1" />);

    act(() => {
      gridLayoutPropsRef.current.onLayoutChange([
        {
          i: "total-watch-time",
          x: 1,
          y: 1,
          w: 3,
          h: 1,
          minW: 2,
          maxW: 6,
          minH: 1,
          maxH: 4,
          static: true,
          isDraggable: false,
          isResizable: false,
        },
      ]);
    });

    const cleaned = {
      i: "total-watch-time",
      x: 1,
      y: 1,
      w: 3,
      h: 1,
      minW: 2,
      maxW: 6,
      minH: 1,
      maxH: 4,
    };
    await waitFor(() => {
      expect(mockSaveDashboardLayout).toHaveBeenCalledWith("c1", [cleaned]);
    });
    expect(gridLayoutPropsRef.current.layout).toEqual([cleaned]);
  });

  it("saves when only minW changes", async () => {
    render(
      <FootprintDashboard
        stats={mockStats}
        channelId="c1"
        initialLayout={[{ i: "total-watch-time", x: 0, y: 0, w: 3, h: 1, minW: 2 }]}
      />
    );

    act(() => {
      gridLayoutPropsRef.current.onLayoutChange([
        { i: "total-watch-time", x: 0, y: 0, w: 3, h: 1, minW: 3 },
      ]);
    });

    await waitFor(() => {
      expect(mockSaveDashboardLayout).toHaveBeenCalledTimes(1);
    });
  });

  it("toMobileLayout sorts by y then x without mutating the input", () => {
    const input = [
      { i: "b", x: 6, y: 1, w: 6, h: 3, minW: 4, minH: 2, maxH: 5 },
      { i: "a", x: 0, y: 1, w: 6, h: 2, minW: 4, minH: 1 },
      { i: "c", x: 0, y: 0, w: 3, h: 1, minW: 2, minH: 1 },
    ];

    const result = toMobileLayout(input);

    expect(result).toEqual([
      { i: "c", x: 0, y: 0, w: 1, h: 1, minH: 1, maxH: undefined },
      { i: "a", x: 0, y: 1, w: 1, h: 2, minH: 1, maxH: undefined },
      { i: "b", x: 0, y: 3, w: 1, h: 3, minH: 2, maxH: 5 },
    ]);
    expect(input.map((item) => item.i)).toEqual(["b", "a", "c"]);
  });
});
