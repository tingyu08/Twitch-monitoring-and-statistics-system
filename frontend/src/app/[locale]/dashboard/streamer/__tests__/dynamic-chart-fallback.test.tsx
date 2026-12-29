import type { ReactElement } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

// mock next/dynamic 為「chunk 永遠不到」，一直渲染
// options.loading，鎖 dynamic 圖表 fallback 的高度 class（拿掉 loading
// 時 mock 回 null、斷言即紅；全站每處都要有 loading 另由 eslint
// no-restricted-syntax 守門）。jsdom 只能鎖 class，高度算式見各
// dynamic 定義處註解。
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

// streamer/page.tsx 的周邊元件/hook 全 mock，只驗 GameStatsChart
// fallback 與外層 min-h 預留
jest.mock("@/features/streamer-dashboard/components/StreamSummaryCards", () => ({
  StreamSummaryCards: () => null,
}));
jest.mock("@/features/streamer-dashboard/components/DisplayPreferences", () => ({
  DisplayPreferences: () => null,
}));
jest.mock("@/features/streamer-dashboard/hooks/useChartData", () => ({
  useTimeSeriesData: () => ({ data: [], isLoading: false, error: null, refresh: jest.fn() }),
  useHeatmapData: () => ({ data: [], isLoading: false, error: null, refresh: jest.fn() }),
  useSubscriptionTrendData: () => ({
    data: [],
    isLoading: false,
    error: null,
    refresh: jest.fn(),
    isEstimated: false,
    currentDataDays: 0,
    minDataDays: 7,
  }),
}));
jest.mock("@/features/streamer-dashboard/hooks/useUiPreferences", () => ({
  useUiPreferences: () => ({
    preferences: {
      showSummaryCards: false,
      showTimeSeriesChart: false,
      showHeatmapChart: false,
      showSubscriptionChart: false,
      showGameStatsChart: true,
    },
    togglePreference: jest.fn(),
    isLoaded: true,
    visibleCount: 1,
  }),
}));
jest.mock("@/components", () => ({ DashboardHeader: () => null }));
jest.mock("@/features/streamer-dashboard/components/QuickActionsPanel", () => ({
  QuickActionsPanel: ({ onManageSettings }: { onManageSettings: () => void }) => (
    <button type="button" onClick={onManageSettings}>
      manage-settings
    </button>
  ),
}));
jest.mock("@/features/streamer-dashboard/components/StreamSettingsEditor", () => ({
  StreamSettingsEditor: () => null,
}));
jest.mock("../useStreamerAuthGate", () => ({
  useStreamerAuthGate: () => ({
    user: { id: "u1" },
    loading: false,
    error: null,
    logout: jest.fn(),
  }),
}));
jest.mock("../useStreamerBootstrap", () => ({ useStreamerBootstrap: () => true }));
jest.mock("../StreamerProfileHeader", () => ({ StreamerProfileHeader: () => null }));
jest.mock("../StreamerAccountCard", () => ({ StreamerAccountCard: () => null }));
jest.mock("../StreamerChartSections", () => ({
  StreamerHeatmapSection: () => null,
  StreamerSubscriptionSection: () => null,
  StreamerTimeSeriesSection: () => null,
}));

import StreamerDashboard from "../page";
// StreamerChartSections 已被上方 mock 供 page 用；section 本體的
// fallback 測試在 dynamic-chart-sections-fallback.test.tsx

describe("dynamic chart fallback（streamer page）", () => {
  it("GameStatsChart fallback 高 300（對齊內部 ChartLoading）、外層 min-h 預留 352", () => {
    const { container } = render(<StreamerDashboard />);
    const fallback = screen.getByText("loading").parentElement?.parentElement;
    expect(fallback).toHaveClass("h-[300px]");
    expect(container.querySelector(".min-h-\\[352px\\]")).not.toBeNull();
  });

  // 設定編輯器 chunk 失敗：點管理設定顯示錯誤對話框（非沒反應），
  // 關閉後遮罩消失，再開又出現（boundary 不卸載、fallback 綁開啟狀態）
  it("chunk 失敗時設定編輯器顯示錯誤對話框，可關閉再開", async () => {
    mockChunkFails = true;
    const user = userEvent.setup();
    render(<StreamerDashboard />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "manage-settings" }));
    const dialog = screen.getByRole("dialog", { name: "error.title" });
    expect(within(dialog).getByRole("button", { name: "error.retry" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "common.close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "manage-settings" }));
    expect(screen.getByRole("dialog", { name: "error.title" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  // GameStats chunk 失敗只顯示同高錯誤卡，頁面其餘部分保留
  it("chunk 失敗時 GameStats 錯誤卡高 300、外層 min-h 仍在", () => {
    mockChunkFails = true;
    const { container } = render(<StreamerDashboard />);
    expect(screen.getByRole("alert")).toHaveClass("h-[300px]");
    expect(container.querySelector(".min-h-\\[352px\\]")).not.toBeNull();
  });
});
