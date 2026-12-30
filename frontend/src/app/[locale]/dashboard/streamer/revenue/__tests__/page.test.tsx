import fs from "fs";
import path from "path";
import React from "react";
import { act, render as rtlRender, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";

import RevenuePage from "../page";
import { HttpClientError, RequestTimeoutError } from "@/lib/api/httpClient";
import zhMessages from "../../../../../../../messages/zh-TW.json";

// 收益頁原無頁面測試。圖表用真元件（next/dynamic
// 不 mock、loader 路徑/export 名寫錯會紅），只 mock recharts 渲染層與
// httpClient 邊界；overview 資料用前後端共用 fixture（後端合約測試斷言
// 真回應等於同一份，後端改欄位名兩邊一起紅）。

const overviewFixture = JSON.parse(
  fs.readFileSync(
    path.resolve(
      __dirname,
      "../../../../../../../../docs/technical/api/fixtures/revenue-overview.json"
    ),
    "utf8"
  )
);

const mockHttpClient = jest.fn();
const mockFetchWithRefresh = jest.fn();

jest.mock("@/lib/api/httpClient", () => ({
  ...jest.requireActual("@/lib/api/httpClient"),
  httpClient: (...args: unknown[]) => mockHttpClient(...args),
  fetchWithRefresh: (...args: unknown[]) => mockFetchWithRefresh(...args),
}));

jest.mock("@/lib/api/getApiUrl", () => ({
  getApiUrl: (p: string) => p,
}));

const mockStartLoginRedirect = jest.fn();
jest.mock("@/lib/api/auth", () => ({
  ...jest.requireActual("@/lib/api/auth"),
  startLoginRedirect: (...args: unknown[]) => mockStartLoginRedirect(...args),
}));

const mockMessages = zhMessages as Record<string, unknown>;

// 翻譯 mock 驗 namespace 存在於 zh-TW.json（子元件
// 拆分後寫錯 namespace 不再假綠）
jest.mock("next-intl", () => ({
  useTranslations: (namespace?: string) => {
    let current: unknown = mockMessages;
    for (const part of (namespace ?? "").split(".").filter(Boolean)) {
      current = (current as Record<string, unknown> | undefined)?.[part];
      if (current == null) throw new Error(`unknown i18n namespace: ${namespace}`);
    }
    // 帶出 minutes 供限流文案斷言等待時間，其餘只回鍵名
    return (key: string, values?: { minutes?: number }) =>
      values?.minutes === undefined ? key : `${key}:${values.minutes}`;
  },
}));

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ locale: "zh-TW" }),
  useRouter: () => ({ push: mockPush }),
}));

// 頁面經 StreamerAuthGate 讀 auth。session 物件須穩定 ref
// （每 render 新物件會讓 gate effect 無限 setState）；預設 streamer，
// 案例改寫 mockSession 模擬 authUnknown/未登入後再解析。
const mockStreamerSession = {
  user: { role: "streamer", streamerId: "s1", twitchUserId: "1", displayName: "S" },
  loading: false,
  authUnknown: false,
  logout: jest.fn(),
};
let mockSession: typeof mockStreamerSession | Record<string, unknown> = mockStreamerSession;
jest.mock("@/features/auth/AuthContext", () => ({
  useAuthSession: () => mockSession,
}));

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock("@/components/charts/SafeResponsiveContainer", () => ({
  SafeResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock("recharts", () => ({
  BarChart: () => <div data-testid="bar-chart" />,
  Bar: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  Legend: () => null,
  PieChart: () => <div data-testid="pie-chart" />,
  Pie: () => null,
  Cell: () => null,
}));

const toastSuccess = toast.success as jest.Mock;
const toastError = toast.error as jest.Mock;

const subscriptionsData = [
  {
    date: "2026-03-01",
    tier1Count: 90,
    tier2Count: 10,
    tier3Count: 0,
    totalSubscribers: 100,
    estimatedRevenue: 500,
  },
  {
    date: "2026-03-30",
    tier1Count: 100,
    tier2Count: 15,
    tier3Count: 5,
    totalSubscribers: 120,
    estimatedRevenue: 612.5,
  },
];

const bitsData = [
  { date: "2026-03-01", totalBits: 5000, estimatedRevenue: 50, eventCount: 30 },
  { date: "2026-03-02", totalBits: 3750, estimatedRevenue: 37.5, eventCount: 12 },
];

let syncBehavior: () => Promise<unknown> = async () => ({ success: true });

function routeHttpClient(url: string) {
  if (url.includes("/revenue/sync")) return syncBehavior();
  if (url.includes("/revenue/overview")) return Promise.resolve(overviewFixture);
  if (url.includes("/revenue/subscriptions")) return Promise.resolve(subscriptionsData);
  if (url.includes("/revenue/bits")) return Promise.resolve(bitsData);
  if (url.includes("/revenue/top-supporters"))
    return Promise.resolve([{ userName: "fan1", totalBits: 1000, eventCount: 3 }]);
  return Promise.reject(new Error(`unexpected url ${url}`));
}

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const wrap = () => (
    <QueryClientProvider client={client}>
      <RevenuePage />
    </QueryClientProvider>
  );
  const result = rtlRender(wrap());
  // auth 解析前後重 render 用同一 QueryClient
  return { ...result, rerenderPage: () => result.rerender(wrap()) };
}

function overviewCallCount() {
  return mockHttpClient.mock.calls.filter(([url]) => String(url).includes("/revenue/overview"))
    .length;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockSession = mockStreamerSession;
  syncBehavior = async () => ({ success: true });
  mockHttpClient.mockImplementation((url: string) => routeHttpClient(url));
  mockFetchWithRefresh.mockResolvedValue({
    ok: true,
    blob: async () => new Blob(["csv"], { type: "text/csv" }),
  });
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("RevenuePage 圖表與分頁（真圖表）", () => {
  it("overview 用共用 fixture 渲染總額與百分比", async () => {
    renderPage();
    expect(await screen.findByText("$387.50")).toBeInTheDocument();
    // 佔比與總額同為本月至今：300/387.5、87.5/387.5；
    // 分子若用整月費率 612.5，期間就與總額不符
    expect(screen.getByText("77.4%")).toBeInTheDocument();
    expect(screen.getByText("22.6%")).toBeInTheDocument();
    expect(screen.getByTestId("pie-chart")).toBeInTheDocument();
    // 唯一 main 含 h1；圖示返回連結要有可讀名稱
    expect(screen.getByRole("main")).toContainElement(
      screen.getByRole("heading", { level: 1, name: "title" })
    );
    expect(screen.getByRole("link", { name: "backToDashboard" })).toBeInTheDocument();
  });

  // 天數選單標籤、分頁選取狀態、匯出揭露狀態
  it("labels the days select and exposes tab/export state (AAG)", async () => {
    renderPage();
    await screen.findByText("$387.50");

    expect(screen.getByLabelText("datePicker.select")).toHaveValue("30");
    const overview = screen.getByRole("button", { name: "overview" });
    const bits = screen.getByRole("button", { name: "bits" });
    expect(overview).toHaveAttribute("aria-pressed", "true");
    expect(bits).toHaveAttribute("aria-pressed", "false");

    await userEvent.click(bits);
    expect(bits).toHaveAttribute("aria-pressed", "true");
    expect(overview).toHaveAttribute("aria-pressed", "false");

    const exportButton = screen.getByRole("button", { name: /export/ });
    expect(exportButton).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(exportButton);
    expect(exportButton).toHaveAttribute("aria-expanded", "true");
  });

  it("切到 subscriptions 顯示成長率與最新訂閱數，days 變更帶入請求", async () => {
    renderPage();
    await screen.findByText("$387.50");
    await userEvent.click(screen.getByRole("button", { name: "subscriptions" }));
    expect(await screen.findByText("+20.0%")).toBeInTheDocument();
    expect(screen.getByText("120")).toBeInTheDocument();
    expect(mockHttpClient).toHaveBeenCalledWith(
      "/api/streamer/revenue/subscriptions?days=30",
      expect.anything()
    );

    await userEvent.selectOptions(screen.getByRole("combobox"), "7");
    await waitFor(() =>
      expect(mockHttpClient).toHaveBeenCalledWith(
        "/api/streamer/revenue/subscriptions?days=7",
        expect.anything()
      )
    );
  });

  it("切到 bits 顯示聚合總計與 top supporters", async () => {
    renderPage();
    await screen.findByText("$387.50");
    await userEvent.click(screen.getByRole("button", { name: "bits" }));
    expect(await screen.findByText("8,750")).toBeInTheDocument();
    expect(screen.getByText("$87.50")).toBeInTheDocument();
    expect(screen.getByText("42")).toBeInTheDocument();
    expect(screen.getByText("fan1")).toBeInTheDocument();
  });
});

describe("RevenuePage 同步", () => {
  it("同步成功 toast 並失效 revenue query 重抓 overview", async () => {
    renderPage();
    await screen.findByText("$387.50");
    expect(overviewCallCount()).toBe(1);

    await userEvent.click(screen.getByRole("button", { name: "sync" }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledTimes(1));
    expect(toastSuccess).toHaveBeenCalledWith("syncSuccess");
    await waitFor(() => expect(overviewCallCount()).toBe(2));
    expect(toastError).not.toHaveBeenCalled();
  });

  // overview render throw（mock httpClient 不跑 validate，
  // 直接注入缺 subscriptions/bits 的形狀；真路徑已被
  // 守衛擋下，此處模擬守衛未預見的壞形狀）面板被 boundary 錯誤卡取代、
  // query inactive；同步成功須移除 inactive 快取並以 epoch
  // 重置 boundary，面板重抓恢復（原行為卡到 reload）。
  it("overview render 錯誤後同步成功恢復面板", async () => {
    let overviewBad = true;
    mockHttpClient.mockImplementation((url: string) =>
      url.includes("/revenue/overview") && overviewBad
        ? Promise.resolve({ totalEstimatedRevenue: 1 })
        : routeHttpClient(url)
    );
    renderPage();
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("$387.50")).not.toBeInTheDocument();

    overviewBad = false;
    await userEvent.click(screen.getByRole("button", { name: "sync" }));

    expect(await screen.findByText("$387.50")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(toastSuccess).toHaveBeenCalledWith("syncSuccess");
  });

  it("同步進行中按鈕 disabled", async () => {
    let resolveSync!: (v: unknown) => void;
    syncBehavior = () => new Promise((resolve) => (resolveSync = resolve));
    renderPage();
    await screen.findByText("$387.50");

    const button = screen.getByRole("button", { name: "sync" });
    await userEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    resolveSync({ success: true });
    await waitFor(() => expect(button).not.toBeDisabled());
  });

  // 後端 sync 504 沒有 code（revenue.controller sync 分支）；前端逾時
  // RequestTimeoutError 有 code 沒有 status。兩條真實路徑都要進 syncTimeout。
  it.each([
    ["504 無 code", () => new HttpClientError("timeout", 504), "syncTimeout"],
    ["RequestTimeoutError 無 status", () => new RequestTimeoutError(), "syncTimeout"],
    ["507 訂閱超限", () => new HttpClientError("too many", 507), "subscriptionLimitExceeded"],
    ["一般 403", () => new HttpClientError("forbidden", 403), "syncPermissionError"],
    [
      "429 帶 Retry-After",
      () => new HttpClientError("limited", 429, 90_000, { code: "RATE_LIMITED" }),
      "syncRateLimited:2",
    ],
    [
      "429 讀不到 Retry-After",
      () => new HttpClientError("limited", 429, undefined, { code: "RATE_LIMITED" }),
      "rateLimited",
    ],
    [
      "500 一般錯誤不串後端 details",
      () => new HttpClientError("boom", 500, undefined, { details: "internal stack detail" }),
      "syncError",
    ],
  ])("同步失敗 %s → toast %s 且不重抓", async (_name, makeError, expectedKey) => {
    syncBehavior = async () => {
      throw makeError();
    };
    renderPage();
    await screen.findByText("$387.50");
    expect(overviewCallCount()).toBe(1);

    await userEvent.click(screen.getByRole("button", { name: "sync" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(toastError).toHaveBeenCalledWith(expectedKey);
    expect(overviewCallCount()).toBe(1);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  // 收益頁沒有授權橫幅，toast 要直接給入口
  it.each([
    [
      "403 帶 TWITCH_REAUTH_REQUIRED",
      () => new HttpClientError("reauth", 403, undefined, { code: "TWITCH_REAUTH_REQUIRED" }),
    ],
    ["401", () => new HttpClientError("unauthorized", 401)],
  ])("同步失敗 %s → toast 附重新授權按鈕且不重抓", async (_name, makeError) => {
    syncBehavior = async () => {
      throw makeError();
    };
    renderPage();
    await screen.findByText("$387.50");

    await userEvent.click(screen.getByRole("button", { name: "sync" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    const [message, options] = toastError.mock.calls[0]!;
    expect(message).toBe("syncAuthError");
    expect(options.action.label).toBe("reauthorizeButton");
    // 預設約 4 秒就消失，來不及讀完再按
    expect(options.duration).toBeGreaterThanOrEqual(10_000);
    expect(mockStartLoginRedirect).not.toHaveBeenCalled();
    options.action.onClick();
    expect(mockStartLoginRedirect).toHaveBeenCalledWith("streamer");
    expect(overviewCallCount()).toBe(1);
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});

describe("RevenuePage 匯出", () => {
  function stubDownload() {
    const clicks: Array<{ href: string; download: string }> = [];
    jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      clicks.push({ href: this.href, download: this.download });
    });
    const createObjectURL = jest.fn(() => "blob:mock-url");
    const revokeObjectURL = jest.fn();
    Object.defineProperty(window.URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
    });
    Object.defineProperty(window.URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
    });
    return { clicks, createObjectURL, revokeObjectURL };
  }

  it("匯出 CSV 成功下載 revenue-report-30days.csv 並 toast", async () => {
    const { clicks, revokeObjectURL } = stubDownload();
    renderPage();
    await screen.findByText("$387.50");

    await userEvent.click(screen.getByRole("button", { name: /export/ }));
    await userEvent.click(screen.getByRole("button", { name: /CSV/ }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("exportSuccess"));
    expect(mockFetchWithRefresh).toHaveBeenCalledWith(
      "/api/streamer/revenue/export?format=csv&days=30",
      expect.anything()
    );
    expect(clicks).toEqual([{ href: "blob:mock-url", download: "revenue-report-30days.csv" }]);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-url");
  });

  it("改 days 後匯出 PDF 帶新天數", async () => {
    const { clicks } = stubDownload();
    renderPage();
    await screen.findByText("$387.50");

    await userEvent.selectOptions(screen.getByRole("combobox"), "7");
    await userEvent.click(screen.getByRole("button", { name: /export/ }));
    await userEvent.click(screen.getByRole("button", { name: /PDF/ }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("exportSuccess"));
    expect(mockFetchWithRefresh).toHaveBeenCalledWith(
      "/api/streamer/revenue/export?format=pdf&days=7",
      expect.anything()
    );
    expect(clicks[0]!.download).toBe("revenue-report-7days.pdf");
  });

  // 匯出進行中改 days，檔名天數必須與實際匯出內容（請求當下的
  // days）一致，不能變成新天數。
  it("匯出進行中改 days，檔名仍是請求當下的天數", async () => {
    const { clicks } = stubDownload();
    let resolveExport!: (v: unknown) => void;
    mockFetchWithRefresh.mockImplementation(
      () => new Promise((resolve) => (resolveExport = resolve))
    );
    renderPage();
    await screen.findByText("$387.50");

    await userEvent.click(screen.getByRole("button", { name: /export/ }));
    await userEvent.click(screen.getByRole("button", { name: /CSV/ }));
    await waitFor(() => expect(mockFetchWithRefresh).toHaveBeenCalledTimes(1));

    await userEvent.selectOptions(screen.getByRole("combobox"), "7");
    resolveExport({ ok: true, blob: async () => new Blob(["csv"]) });

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("exportSuccess"));
    expect(clicks[0]!.download).toBe("revenue-report-30days.csv");
  });

  it("匯出失敗 toast 在地化訊息（504 → timeout）", async () => {
    stubDownload();
    mockFetchWithRefresh.mockResolvedValue({
      ok: false,
      status: 504,
      json: async () => ({ error: "Revenue query timeout", code: "QUERY_TIMEOUT" }),
    });
    renderPage();
    await screen.findByText("$387.50");

    await userEvent.click(screen.getByRole("button", { name: /export/ }));
    await userEvent.click(screen.getByRole("button", { name: /CSV/ }));

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(toastError).toHaveBeenCalledWith("exportError: timeout");
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  // 拆 RevenueExportMenu 前特徵測試
  it("匯出選單二次點擊關閉且不匯出，選格式後選單關閉", async () => {
    stubDownload();
    renderPage();
    await screen.findByText("$387.50");

    const exportButton = screen.getByRole("button", { name: "export" });
    await userEvent.click(exportButton);
    expect(screen.getByRole("button", { name: /CSV/ })).toHaveClass("rounded-t-lg");
    expect(screen.getByRole("button", { name: /PDF/ })).toHaveClass("rounded-b-lg");

    await userEvent.click(exportButton);
    expect(screen.queryByRole("button", { name: /CSV/ })).not.toBeInTheDocument();
    expect(exportButton).toHaveAttribute("aria-expanded", "false");
    expect(mockFetchWithRefresh).not.toHaveBeenCalled();

    await userEvent.click(exportButton);
    await userEvent.click(screen.getByRole("button", { name: /CSV/ }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("exportSuccess"));
    expect(screen.queryByRole("button", { name: /CSV/ })).not.toBeInTheDocument();
    expect(exportButton).toHaveAttribute("aria-expanded", "false");
  });

  it("匯出進行中匯出鈕 disabled，完成後恢復", async () => {
    stubDownload();
    let resolveExport!: (v: unknown) => void;
    mockFetchWithRefresh.mockImplementation(
      () => new Promise((resolve) => (resolveExport = resolve))
    );
    renderPage();
    await screen.findByText("$387.50");

    const exportButton = screen.getByRole("button", { name: "export" });
    await userEvent.click(exportButton);
    await userEvent.click(screen.getByRole("button", { name: /CSV/ }));
    // 選單 state 內移後 pending 經 notifyManager 非同步傳回，
    // disabled 斷言須 waitFor（舊碼同 commit、新碼差一個 macrotask）
    await waitFor(() => expect(exportButton).toBeDisabled());

    resolveExport({ ok: true, blob: async () => new Blob(["csv"]) });
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("exportSuccess"));
    await waitFor(() => expect(exportButton).not.toBeDisabled());
  });

  it("選單開著時改 days 再匯出，帶新天數且選單不被重置", async () => {
    const { clicks } = stubDownload();
    renderPage();
    await screen.findByText("$387.50");

    await userEvent.click(screen.getByRole("button", { name: "export" }));
    await userEvent.selectOptions(screen.getByRole("combobox"), "7");
    expect(screen.getByRole("button", { name: /PDF/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /PDF/ }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("exportSuccess"));
    expect(mockFetchWithRefresh).toHaveBeenCalledWith(
      "/api/streamer/revenue/export?format=pdf&days=7",
      expect.anything()
    );
    expect(clicks[0]!.download).toBe("revenue-report-7days.pdf");
  });

  it("同步進行中匯出鈕不 disabled", async () => {
    let resolveSync!: (v: unknown) => void;
    syncBehavior = () => new Promise((resolve) => (resolveSync = resolve));
    renderPage();
    await screen.findByText("$387.50");

    await userEvent.click(screen.getByRole("button", { name: "sync" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "sync" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "export" })).not.toBeDisabled();

    resolveSync({ success: true });
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("syncSuccess"));
  });
});

// auth 未確認前不抓 revenue、sync/export 鈕不存在，
// 解析成 streamer 後才掛載面板抓資料；未登入顯示 gate 錯誤不抓。
describe("RevenuePage auth gate (ACQ)", () => {
  it("authUnknown 期間顯示重試文案、不抓、無 sync 鈕；解析後才抓", async () => {
    mockSession = { user: null, loading: false, authUnknown: true, logout: jest.fn() };
    const { rerenderPage } = renderPage();

    expect(screen.getByText("authUnknownRetry")).toBeInTheDocument();
    expect(mockHttpClient).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "sync" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /export/ })).not.toBeInTheDocument();

    mockSession = mockStreamerSession;
    rerenderPage();
    expect(await screen.findByText("$387.50")).toBeInTheDocument();
    expect(overviewCallCount()).toBeGreaterThan(0);
  });

  it("未登入顯示 gate 錯誤、不抓；1.5 秒內離開不被導回首頁", () => {
    jest.useFakeTimers();
    try {
      mockSession = { user: null, loading: false, authUnknown: false, logout: jest.fn() };
      const { unmount } = renderPage();

      expect(screen.getByText("dashboardLoadFailed")).toBeInTheDocument();
      expect(screen.getByText("dashboardFetchFailed")).toBeInTheDocument();
      expect(mockHttpClient).not.toHaveBeenCalled();

      // 導頁計時器 cleanup，卸載後推進時間不得 push
      unmount();
      act(() => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockPush).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});
