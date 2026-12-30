/**
 * 足跡卡片的鍵盤移動與縮放。
 *
 * adjustCard 以預設版面逐案驗算；元件部分用真卡片與真 zh-TW 文案
 * render FootprintDashboard，只替換格線（jsdom 沒有版面）與存檔 API，
 * 驗證把手 → 版面 → 存檔整條路徑。真格線的收合規則由
 * e2e/viewer-footprint.spec.ts 驗證。
 */
import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { saveDashboardLayout, type DashboardLayoutItem } from "@/lib/api/dashboard-layout";
import type { LifetimeStatsResponse } from "@/lib/api/lifetime-stats";
import zhMessages from "../../../../../messages/zh-TW.json";
import { adjustCard } from "../CardGridFrame";
import { FootprintDashboard } from "../FootprintDashboard";

const mockMessages = zhMessages as Record<string, unknown>;

jest.mock("next-intl", () => ({
  useTranslations: (namespace?: string) => (key: string, values?: Record<string, unknown>) => {
    let node: unknown = mockMessages;
    for (const part of [...(namespace ? [namespace] : []), key].join(".").split(".")) {
      node = (node as Record<string, unknown> | undefined)?.[part];
    }
    if (typeof node !== "string") throw new Error(`unknown i18n key: ${namespace}.${key}`);
    return node.replace(/\{(\w+)\}/g, (_match, name: string) => {
      if (values?.[name] === undefined) throw new Error(`missing i18n value ${name} for ${key}`);
      return String(values[name]);
    });
  },
  useLocale: () => "zh-TW",
}));

jest.mock("react-grid-layout/legacy", () => ({
  __esModule: true,
  default: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

jest.mock("lodash.debounce", () => <A extends unknown[], R>(fn: (...args: A) => R) => {
  const debounced = (...args: A) => fn(...args);
  debounced.cancel = () => undefined;
  debounced.flush = () => undefined;
  return debounced;
});

jest.mock("@/lib/api/dashboard-layout", () => ({
  saveDashboardLayout: jest.fn().mockResolvedValue(undefined),
  resetDashboardLayout: jest.fn(),
}));

// 雷達圖需要 recharts 與容器尺寸，與把手無關
jest.mock("../cards/RadarChartCard", () => ({ RadarChartCard: () => null }));

const LEFT = { dx: -1, dy: 0 };
const RIGHT = { dx: 1, dy: 0 };
const UP = { dx: 0, dy: -1 };
const DOWN = { dx: 0, dy: 1 };

const LAYOUT: DashboardLayoutItem[] = [
  { i: "total-watch-time", x: 0, y: 0, w: 3, h: 1, minW: 2, minH: 1 },
  { i: "total-messages", x: 3, y: 0, w: 3, h: 1, minW: 2, minH: 1 },
  { i: "tracking-days", x: 6, y: 0, w: 3, h: 1, minW: 2, minH: 1 },
  { i: "streak", x: 9, y: 0, w: 3, h: 1, minW: 2, minH: 1 },
  { i: "radar-chart", x: 0, y: 1, w: 6, h: 3, minW: 4, minH: 2 },
  { i: "badges", x: 6, y: 1, w: 6, h: 3, minW: 4, minH: 2 },
  { i: "most-active-month", x: 0, y: 4, w: 4, h: 1, minW: 2, minH: 1 },
  { i: "ranking", x: 4, y: 4, w: 4, h: 1, minW: 3, minH: 1 },
  { i: "avg-session", x: 8, y: 4, w: 4, h: 1, minW: 2, minH: 1 },
];

/** 只列出與 LAYOUT 不同的卡片，格式 [x, y, w, h]。 */
function changes(next: DashboardLayoutItem[] | null) {
  if (!next) return null;
  // 順序不變才不會被當成版面變更多存一次
  expect(next.map(({ i }) => i)).toEqual(LAYOUT.map(({ i }) => i));
  return Object.fromEntries(
    next
      .filter((item, index) => JSON.stringify(item) !== JSON.stringify(LAYOUT[index]))
      .map(({ i, x, y, w, h }) => [i, [x, y, w, h]])
  );
}

describe("adjustCard 移動", () => {
  it("左移時佔住目標格，被壓到的卡片往下讓", () => {
    expect(changes(adjustCard(LAYOUT, "streak", LEFT, false))).toEqual({
      streak: [8, 0, 3, 1],
      "tracking-days": [6, 1, 3, 1],
      badges: [6, 2, 6, 3],
      ranking: [4, 5, 4, 1],
      "avg-session": [8, 5, 4, 1],
    });
  });

  it("左移再右移回到原版面", () => {
    const moved = adjustCard(LAYOUT, "streak", LEFT, false);
    expect(adjustCard(moved ?? [], "streak", RIGHT, false)).toEqual(LAYOUT);
  });

  // 下方徽章卡高三列：只移一列會被收合彈回原位，須一次越過整張
  it("下移一次就越過下方較高的卡片", () => {
    expect(changes(adjustCard(LAYOUT, "streak", DOWN, false))).toEqual({
      streak: [9, 4, 3, 1],
      "avg-session": [8, 5, 4, 1],
    });
  });

  it("上移一次就越過上方較高的卡片", () => {
    expect(changes(adjustCard(LAYOUT, "avg-session", UP, false))).toEqual({
      "avg-session": [8, 1, 4, 1],
      badges: [6, 2, 6, 3],
      ranking: [4, 5, 4, 1],
    });
  });

  it.each([
    ["左緣", "total-watch-time", LEFT],
    ["右緣", "streak", RIGHT],
    ["頂端", "streak", UP],
    ["底端", "avg-session", DOWN],
    ["不存在的卡片", "unknown", LEFT],
  ])("%s 無法再移動時回傳 null", (_label, id, step) => {
    expect(adjustCard(LAYOUT, id, step, false)).toBeNull();
  });
});

describe("adjustCard 縮放", () => {
  it("拉高時下方卡片往下讓", () => {
    expect(changes(adjustCard(LAYOUT, "streak", DOWN, true))).toEqual({
      streak: [9, 0, 3, 2],
      badges: [6, 2, 6, 3],
      ranking: [4, 5, 4, 1],
      "avg-session": [8, 5, 4, 1],
    });
  });

  it("縮窄只改寬度", () => {
    expect(changes(adjustCard(LAYOUT, "streak", LEFT, true))).toEqual({ streak: [9, 0, 2, 1] });
  });

  it.each<[string, Partial<DashboardLayoutItem>, typeof LEFT]>([
    ["超出右緣", {}, RIGHT],
    ["低於 minW", { minW: 3 }, LEFT],
    ["低於 minH", { h: 2, minH: 2 }, UP],
    ["超過 maxW", { x: 0, maxW: 3 }, RIGHT],
    ["超過 maxH", { maxH: 1 }, DOWN],
    ["超過後端高度上限", { h: 50 }, DOWN],
  ])("%s 時回傳 null", (_label, override, step) => {
    const card = { i: "streak", x: 9, y: 0, w: 3, h: 1, ...override };
    expect(adjustCard([card], "streak", step, true)).toBeNull();
  });

  it("沒有設定下限的卡片最小縮到一格", () => {
    const card = { i: "streak", x: 0, y: 0, w: 1, h: 1 };
    expect(adjustCard([card], "streak", LEFT, true)).toBeNull();
    expect(adjustCard([card], "streak", UP, true)).toBeNull();
  });
});

const stats: LifetimeStatsResponse = {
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
    loyalty: { trackingDays: 10, longestStreakDays: 12, currentStreakDays: 5 },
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

const mockSave = saveDashboardLayout as jest.MockedFunction<typeof saveDashboardLayout>;

function lastSaved(id: string) {
  return mockSave.mock.lastCall?.[1].find((item) => item.i === id);
}

describe("足跡卡片把手", () => {
  beforeEach(() => {
    mockSave.mockClear();
    Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  });

  it("Tab 到把手後用方向鍵移動、Shift 加方向鍵縮放，並存檔與播報", async () => {
    const user = userEvent.setup();
    render(<FootprintDashboard stats={stats} channelId="c1" />);
    const handle = screen.getByRole("button", { name: "移動或縮放「連續活躍」卡片" });
    expect(handle).toHaveAccessibleDescription(/方向鍵移動/);

    // 把手本身要在 Tab 順序內：重置鈕之後依卡片順序，第五站是連續活躍
    for (let i = 0; i < 5; i += 1) await user.tab();
    expect(handle).toHaveFocus();

    await user.keyboard("{ArrowLeft}");
    expect(mockSave).toHaveBeenLastCalledWith("c1", expect.any(Array));
    expect(lastSaved("streak")).toMatchObject({ x: 8, y: 0, w: 3, h: 1 });
    expect(lastSaved("tracking-days")).toMatchObject({ x: 6, y: 1 });
    expect(screen.getByRole("status")).toHaveTextContent("第 1 列、第 9 欄，寬 3 格、高 1 格");

    await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
    expect(lastSaved("streak")).toMatchObject({ x: 8, y: 0, w: 3, h: 2 });
    expect(screen.getByRole("status")).toHaveTextContent("第 1 列、第 9 欄，寬 3 格、高 2 格");
    expect(handle).toHaveFocus();
  });

  it("到邊界時播報無法調整、不存檔，仍擋下捲頁", () => {
    render(<FootprintDashboard stats={stats} channelId="c1" />);
    const handle = screen.getByRole("button", { name: "移動或縮放「連續活躍」卡片" });

    // fireEvent 回傳 false 表示 defaultPrevented
    expect(fireEvent.keyDown(handle, { key: "ArrowRight" })).toBe(false);
    expect(screen.getByRole("status")).toHaveTextContent("無法再往這個方向調整");
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("其他按鍵與 Alt/Ctrl/Meta 組合鍵不攔截", () => {
    render(<FootprintDashboard stats={stats} channelId="c1" />);
    const handle = screen.getByRole("button", { name: "移動或縮放「連續活躍」卡片" });

    for (const init of [
      { key: "Tab" },
      { key: "ArrowLeft", altKey: true },
      { key: "ArrowLeft", ctrlKey: true },
      { key: "ArrowLeft", metaKey: true },
    ]) {
      expect(fireEvent.keyDown(handle, init)).toBe(true);
    }
    expect(mockSave).not.toHaveBeenCalled();
  });

  // 拖完卡片後按方向鍵是想捲頁，把手拿到焦點就會變成移動卡片
  it("滑鼠點把手不取得焦點", async () => {
    const user = userEvent.setup();
    render(<FootprintDashboard stats={stats} channelId="c1" />);
    const handle = screen.getByRole("button", { name: "移動或縮放「連續活躍」卡片" });

    await user.click(handle);
    expect(handle).not.toHaveFocus();
  });

  // 內容比卡片高時 flex 先壓縮把手；實際高度由
  // e2e/viewer-footprint.spec.ts 驗證
  it("每張卡片的把手都固定高度，不被內容壓縮", () => {
    const { container } = render(<FootprintDashboard stats={stats} channelId="c1" />);

    const handles = container.querySelectorAll("button.drag-handle");
    // 九張卡片扣掉被替換的雷達圖
    expect(handles).toHaveLength(8);
    for (const handle of handles) expect(handle).toHaveClass("h-6", "shrink-0");
  });

  it("手機不能調整版面，把手不進 Tab 順序也不顯示操作說明", () => {
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    const { container } = render(<FootprintDashboard stats={stats} channelId="c1" />);

    expect(container.querySelectorAll(".drag-handle").length).toBeGreaterThan(0);
    expect(container.querySelector("button.drag-handle")).toBeNull();
    expect(screen.queryByText(/方向鍵/)).not.toBeInTheDocument();
  });
});
