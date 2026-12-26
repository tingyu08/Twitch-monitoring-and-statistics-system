import { act, render as rtlRender, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import RevenuePage from "../page";
import { HttpClientError } from "@/lib/api/httpClient";

/**
 * 第 6 輪審查 ACO：revenue 延遲重播真路徑（ACK 交接殘餘）。
 *
 * 與 page.test.tsx 不同，本檔不 mock recharts 與
 * SafeResponsiveContainer：jsdom 無版面，stub ResizeObserver 手動
 * 送尺寸，讓真 recharts 真的 render、tickFormatter 真的執行。
 * render 真 RevenuePage 而非自包 withChartBoundary，鎖 page.tsx
 * 的 ["days"] reset 接線（拆掉接線本檔要紅）。
 *
 * 兩種錯誤路徑各一段：
 * - 產線路徑：mock httpClient 套用 options.validate（比照真
 *   httpClient finalizeResult，失敗丟 INVALID_RESPONSE），數字
 *   date 被 ACO 守衛擋下走 RevenueErrorState；切 days 先 spinner
 *   收卡、再壞卡重掛重播（使用者觸發、ACK 結論不做寬限）。
 * - 機制段：mock 不套 validate 讓數字 date 直達元件，模擬守衛
 *   未預見的未來 render throw；尺寸到達前無錯誤卡（延遲）、
 *   尺寸到達後 tickFormatter 裸 slice throw 出 boundary 卡，
 *   切 days spinner 收卡、再 throw 重掛重播。
 */

const mockHttpClient = jest.fn();

jest.mock("@/lib/api/httpClient", () => ({
  ...jest.requireActual("@/lib/api/httpClient"),
  httpClient: (...args: unknown[]) => mockHttpClient(...args),
  fetchWithRefresh: jest.fn(),
}));

jest.mock("@/lib/api/getApiUrl", () => ({
  getApiUrl: (p: string) => p,
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

jest.mock("next/navigation", () => ({
  useParams: () => ({ locale: "zh-TW" }),
  useRouter: () => ({ push: jest.fn() }),
}));

// ADA：ACQ gate（ACO 新增本檔後平行合入）讀 auth，補 streamer
// session 讓真 gate 掛載內容；user 物件須穩定 ref，否則 gate
// effect 每 render setUser 新物件不收斂。只 mock auth/router
// 邊界，validate 守衛與 recharts 真路徑不斷言外掛。
const mockAuthUser = { role: "streamer", streamerId: "s1", twitchUserId: "1", displayName: "S" };
jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => ({
    user: mockAuthUser,
    loading: false,
    authUnknown: false,
    logout: jest.fn(),
  }),
}));

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock("@/lib/report-client-error", () => ({
  reportClientError: jest.fn(),
}));

// SafeResponsiveContainer 靠 ResizeObserver 拿尺寸；收集 callback
// 手動 fire，控制「尺寸到達」時點（延遲 throw 的觸發點）。
const resizeCallbacks: ResizeObserverCallback[] = [];
global.ResizeObserver = class {
  constructor(callback: ResizeObserverCallback) {
    resizeCallbacks.push(callback);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

function fireSize() {
  act(() => {
    for (const callback of resizeCallbacks.splice(0)) {
      callback(
        [{ contentRect: { width: 600, height: 300 } }] as ResizeObserverEntry[],
        {} as ResizeObserver
      );
    }
  });
}

const overviewData = {
  subscriptions: { current: 1, tier1: 1, tier2: 0, tier3: 0, estimatedMonthlyRevenue: 5 },
  bits: { totalBits: 100, estimatedRevenue: 1, eventCount: 2 },
  totalEstimatedRevenue: 6,
};

type PanelMode = "bad-validate" | "bad-raw" | "pending" | "good";
let panelMode: PanelMode = "good";
let resolvePending: ((data: unknown) => void) | null = null;

interface PanelCase {
  tab: string;
  urlPart: string;
  summaryKey: string;
  good: unknown[];
  bad: unknown[];
}

const PANELS: PanelCase[] = [
  {
    tab: "bits",
    urlPart: "/revenue/bits",
    summaryKey: "totalBits",
    good: [{ date: "2026-03-10", totalBits: 100, estimatedRevenue: 1, eventCount: 2 }],
    bad: [{ date: 20260310, totalBits: 100, estimatedRevenue: 1, eventCount: 2 }],
  },
  {
    tab: "subscriptions",
    urlPart: "/revenue/subscriptions",
    summaryKey: "totalSubs",
    good: [
      {
        date: "2026-03-10",
        tier1Count: 1,
        tier2Count: 0,
        tier3Count: 0,
        totalSubscribers: 1,
        estimatedRevenue: 5,
      },
    ],
    bad: [
      {
        date: 20260310,
        tier1Count: 1,
        tier2Count: 0,
        tier3Count: 0,
        totalSubscribers: 1,
        estimatedRevenue: 5,
      },
    ],
  },
];

function installHttpMock(panel: PanelCase) {
  mockHttpClient.mockImplementation(
    (url: string, options?: { validate?: (data: unknown) => boolean }) => {
      if (url.includes("/revenue/overview")) return Promise.resolve(overviewData);
      if (url.includes("/revenue/top-supporters")) return Promise.resolve([]);
      if (!url.includes(panel.urlPart)) {
        return Promise.reject(new Error(`unexpected url ${url}`));
      }
      const settle = (data: unknown) => {
        // 產線路徑套 validate（真 httpClient 行為）；機制段不套，
        // 讓壞形狀直達元件模擬守衛未預見的 throw。
        if (panelMode === "bad-validate" && options?.validate && !options.validate(data)) {
          throw new HttpClientError("Invalid response from server", 200, undefined, {
            code: "INVALID_RESPONSE",
          });
        }
        return data;
      };
      if (panelMode === "pending") {
        return new Promise((resolve, reject) => {
          resolvePending = (data) => {
            try {
              resolve(settle(data));
            } catch (error) {
              reject(error);
            }
          };
        });
      }
      return Promise.resolve().then(() => settle(panelMode === "good" ? panel.good : panel.bad));
    }
  );
}

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return rtlRender(<RevenuePage />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

async function openPanel(user: ReturnType<typeof userEvent.setup>, panel: PanelCase) {
  await user.click(screen.getByRole("button", { name: panel.tab }));
}

async function switchDaysTo7(user: ReturnType<typeof userEvent.setup>) {
  panelMode = "pending";
  await user.selectOptions(screen.getByLabelText("datePicker.select"), "7");
  // spinner 期間錯誤卡收起、無 alert 播報
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  expect(document.querySelector(".animate-spin")).not.toBeNull();
}

describe("revenue 延遲重播真路徑 (ACO)", () => {
  // ADA：真 recharts 冷載首案約 2.7s，平行負載下曾逾預設 5s
  jest.setTimeout(15000);
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    mockHttpClient.mockReset();
    resizeCallbacks.length = 0;
    resolvePending = null;
    consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it.each(PANELS)(
    "$tab 產線路徑：守衛擋數字 date 出 API 錯誤卡，切 days spinner 收卡、再壞重掛重播",
    async (panel) => {
      const user = userEvent.setup();
      installHttpMock(panel);
      panelMode = "bad-validate";
      renderPage();
      await openPanel(user, panel);

      const firstCard = await screen.findByRole("alert");
      // RevenueErrorState（INVALID_RESPONSE → generic 文案），不是
      // boundary 卡：無重新整理鈕。只斷言 alert 會假綠。
      expect(firstCard).toHaveTextContent("generic");
      expect(screen.queryByRole("button", { name: "error.retry" })).not.toBeInTheDocument();

      await switchDaysTo7(user);
      panelMode = "bad-validate";
      act(() => resolvePending?.(panel.bad));

      const secondCard = await screen.findByRole("alert");
      expect(secondCard).not.toBe(firstCard);
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(secondCard).toHaveTextContent("generic");
    }
  );

  it.each(PANELS)(
    "$tab 機制段（繞守衛）：真 recharts 尺寸到達才 throw，切 days spinner 收卡、再 throw 重掛重播",
    async (panel) => {
      const user = userEvent.setup();
      installHttpMock(panel);
      panelMode = "bad-raw";
      renderPage();
      await openPanel(user, panel);

      // 資料已到（摘要卡出現）、圖還在等尺寸：此時無錯誤卡，
      // 證明 throw 是延遲的（尺寸到達才發生），不是同步 throw。
      expect(await screen.findByText(panel.summaryKey)).toBeInTheDocument();
      expect(screen.getByText("loadingChart")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      fireSize();
      const firstCard = await screen.findByRole("alert");
      expect(firstCard).toHaveTextContent("streamer.charts.states.errorTitle");
      expect(screen.getByRole("button", { name: "error.retry" })).toBeInTheDocument();

      await switchDaysTo7(user);
      panelMode = "bad-raw";
      act(() => resolvePending?.(panel.bad));

      expect(await screen.findByText(panel.summaryKey)).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      fireSize();

      const secondCard = await screen.findByRole("alert");
      expect(secondCard).not.toBe(firstCard);
      expect(screen.getAllByRole("alert")).toHaveLength(1);
    }
  );

  it.each(PANELS)("$tab 正常資料：真 recharts tick 顯示 MM-DD", async (panel) => {
    const user = userEvent.setup();
    installHttpMock(panel);
    panelMode = "good";
    const { container } = renderPage();
    await openPanel(user, panel);

    expect(await screen.findByText(panel.summaryKey)).toBeInTheDocument();
    fireSize();

    await waitFor(() => expect(container.querySelector("svg")).not.toBeNull());
    expect(await screen.findByText("03-10")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
