import { render as rtlRender, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { RevenueOverview } from "../RevenueOverview";
import zhMessages from "../../../../../messages/zh-TW.json";

const mockHttpClient = jest.fn();

jest.mock("@/lib/api/httpClient", () => ({
  httpClient: (...args: unknown[]) => mockHttpClient(...args),
  fetchWithRefresh: jest.fn(),
}));

// 元件改 useQuery，render 需 QueryClientProvider。
function render(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

jest.mock("@/lib/api/getApiUrl", () => ({
  getApiUrl: (path: string) => path,
}));

// 翻譯 mock 用真 zh-TW 文案代入，namespace/key 寫錯或
// 缺插值直接 throw（子元件自呼 useTranslations 後不再假綠）。
const mockMessages = zhMessages as Record<string, unknown>;

jest.mock("next-intl", () => ({
  useTranslations: (namespace?: string) => {
    let current: unknown = mockMessages;
    for (const part of (namespace ?? "").split(".").filter(Boolean)) {
      current = (current as Record<string, unknown> | undefined)?.[part];
      if (current == null) throw new Error(`unknown i18n namespace: ${namespace}`);
    }
    return (key: string, values?: Record<string, string | number>) => {
      let node: unknown = current;
      for (const part of key.split(".")) {
        node = (node as Record<string, unknown> | undefined)?.[part];
        if (node == null) throw new Error(`unknown i18n key: ${namespace}.${key}`);
      }
      if (typeof node !== "string") {
        throw new Error(`i18n key is not a string: ${namespace}.${key}`);
      }
      return node.replace(/\{(\w+)\}/g, (_match, name: string) => {
        const value = values?.[name];
        if (value === undefined) throw new Error(`missing i18n value ${name} for ${key}`);
        return String(value);
      });
    };
  },
}));

jest.mock("@/components/charts/SafeResponsiveContainer", () => ({
  SafeResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

// recharts mock 暴露 props（pie data/Cell fill/formatter 結果），
// 只渲染空 div 的話 formatter 永遠不會被呼叫、改壞也不會紅。
jest.mock("recharts", () => ({
  PieChart: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="pie-chart">{children}</div>
  ),
  Pie: ({ data, children }: { data: unknown; children: React.ReactNode }) => (
    <div data-testid="pie" data-slices={JSON.stringify(data)}>
      {children}
    </div>
  ),
  Cell: ({ fill }: { fill: string }) => <div data-testid="pie-cell" data-fill={fill} />,
  Tooltip: ({ formatter }: { formatter: (value?: number) => unknown }) => (
    <div
      data-testid="pie-tooltip"
      data-formatted={JSON.stringify(formatter(12.3))}
      data-formatted-empty={JSON.stringify(formatter(undefined))}
    />
  ),
  Legend: ({ formatter }: { formatter: (value: string) => React.ReactNode }) => (
    <div data-testid="pie-legend">{formatter("訂閱收益")}</div>
  ),
}));

// 標籤與數值配對斷言：只抓數字抓不到 tier/百分比對調。
function expectRow(label: string, value: string) {
  const row = screen.getByText(label).closest("div");
  expect(row).not.toBeNull();
  expect(row).toHaveTextContent(value);
}

describe("RevenueOverview", () => {
  beforeEach(() => {
    mockHttpClient.mockReset();
  });

  // 特徵測試（拆分前先鎖，拆後不改仍綠）。數值刻意 >= 1000：
  // 只有 bits.totalBits 有千分位，current/tier/eventCount 沒有。
  it("renders total, both source cards with paired rows, and pie props", async () => {
    mockHttpClient.mockResolvedValue({
      subscriptions: {
        current: 1234,
        estimatedMonthlyRevenue: 150,
        tier1: 1000,
        tier2: 200,
        tier3: 34,
      },
      bits: { totalBits: 12345, estimatedRevenue: 24.5, eventCount: 1234 },
      totalEstimatedRevenue: 174.5,
      monthToDate: {
        startDate: "2026-03-01",
        endDate: "2026-03-15",
        days: 15,
        snapshotDays: 14,
        subscriptionRevenue: 75.5,
        totalRevenue: 100,
      },
    });

    render(<RevenueOverview />);

    // 總額卡漸層最差站 gray-400 小字僅約 4.19，標籤與
    // 免責小字須 gray-300（掃描鎖擋不住退回 gray-400）
    expect(await screen.findByText("本月至今預估收益")).toHaveClass("text-gray-300");
    expect(
      screen.getByText(
        "收益為預估值：訂閱以標準 50% 分潤計算，Bits 以每個 0.01 美元全額計算，實際收益可能因地區與合約而異。"
      )
    ).toHaveClass("text-gray-300");
    expect(screen.getByText("$100.00")).toBeInTheDocument();

    expect(screen.getByText("$75.50")).toBeInTheDocument();
    // 整月費率退為副列、期間與快照涵蓋取自 payload（不看系統時鐘）
    expectRow("月費率（最新快照）", "$150.00");
    expect(screen.getByText("2026-03-01 – 2026-03-15（UTC）")).toBeInTheDocument();
    expect(screen.getByText("快照涵蓋 14/15 天")).toBeInTheDocument();
    expect(screen.getByText("75.5%")).toBeInTheDocument();
    expectRow("訂閱總數", "1234");
    expectRow("Tier 1", "1000");
    expectRow("Tier 2", "200");
    expectRow("Tier 3", "34");

    expect(screen.getByText("$24.50")).toBeInTheDocument();
    expect(screen.getByText("24.5%")).toBeInTheDocument();
    expectRow("Bits 總數", "12,345");
    expectRow("贊助次數", "1234");
    expectRow("轉換比例", "100 Bits = $1.00");

    const pie = screen.getByTestId("pie");
    expect(JSON.parse(pie.getAttribute("data-slices") ?? "[]")).toEqual([
      { name: "訂閱收益", value: 75.5, color: "#8B5CF6" },
      { name: "Bits 贊助", value: 24.5, color: "#F97316" },
    ]);
    expect(screen.getAllByTestId("pie-cell").map((c) => c.getAttribute("data-fill"))).toEqual([
      "#8B5CF6",
      "#F97316",
    ]);
    expect(screen.getByTestId("pie-tooltip")).toHaveAttribute(
      "data-formatted",
      JSON.stringify(["$12.30", ""])
    );
    expect(screen.getByTestId("pie-tooltip")).toHaveAttribute(
      "data-formatted-empty",
      JSON.stringify(["$0.00", ""])
    );
    const legendLabel = screen.getByTestId("pie-legend").firstElementChild as HTMLElement;
    expect(legendLabel).toHaveTextContent("訂閱收益");
    expect(legendLabel.style.color).toBe("rgb(229, 231, 235)");
  });

  // 只有 bits 有收益：餅圖單切片仍要是 bits 的橘色（按 key 上色、非 index）
  it("colors the single bits slice orange when subscriptions are zero", async () => {
    mockHttpClient.mockResolvedValue({
      subscriptions: { current: 0, estimatedMonthlyRevenue: 0, tier1: 0, tier2: 0, tier3: 0 },
      bits: { totalBits: 1000, estimatedRevenue: 10, eventCount: 5 },
      totalEstimatedRevenue: 10,
      monthToDate: {
        startDate: "2026-03-01",
        endDate: "2026-03-15",
        days: 15,
        snapshotDays: 15,
        subscriptionRevenue: 0,
        totalRevenue: 10,
      },
    });

    render(<RevenueOverview />);

    expect(await screen.findByText("本月至今預估收益")).toBeInTheDocument();
    expect(screen.getByText("0.0%")).toBeInTheDocument();
    expect(screen.getByText("100.0%")).toBeInTheDocument();
    const pie = screen.getByTestId("pie");
    expect(JSON.parse(pie.getAttribute("data-slices") ?? "[]")).toEqual([
      { name: "Bits 贊助", value: 10, color: "#F97316" },
    ]);
    expect(screen.getAllByTestId("pie-cell").map((c) => c.getAttribute("data-fill"))).toEqual([
      "#F97316",
    ]);
  });

  // 真正的「沒收益」是全零物件（null 過不了 validate 守衛、會變錯誤）
  it("renders zeros without a pie for an all-zero overview", async () => {
    mockHttpClient.mockResolvedValue({
      subscriptions: { current: 0, estimatedMonthlyRevenue: 0, tier1: 0, tier2: 0, tier3: 0 },
      bits: { totalBits: 0, estimatedRevenue: 0, eventCount: 0 },
      totalEstimatedRevenue: 0,
      monthToDate: {
        startDate: "2026-03-01",
        endDate: "2026-03-15",
        days: 15,
        snapshotDays: 15,
        subscriptionRevenue: 0,
        totalRevenue: 0,
      },
    });

    render(<RevenueOverview />);

    expect(await screen.findByText("本月至今預估收益")).toBeInTheDocument();
    // 總額/訂閱本月至今/Bits/月費率副列共 4 處 $0.00
    expect(screen.getAllByText("$0.00")).toHaveLength(4);
    expect(screen.getAllByText("0.0%")).toHaveLength(2);
    expect(screen.queryByTestId("pie-chart")).not.toBeInTheDocument();
    expect(screen.queryByText("尚無收益數據")).not.toBeInTheDocument();
  });

  // 本月無快照無法折算：訂閱金額與佔比顯示「—」、無餅圖、
  // 總額僅 Bits，不拿整月費率冒充
  it("shows unavailable prorating when subscriptionRevenue is null", async () => {
    mockHttpClient.mockResolvedValue({
      subscriptions: { current: 10, estimatedMonthlyRevenue: 50, tier1: 10, tier2: 0, tier3: 0 },
      bits: { totalBits: 1000, estimatedRevenue: 10, eventCount: 5 },
      totalEstimatedRevenue: 60,
      monthToDate: {
        startDate: "2026-04-01",
        endDate: "2026-04-01",
        days: 1,
        snapshotDays: 0,
        subscriptionRevenue: null,
        totalRevenue: 10,
      },
    });

    render(<RevenueOverview />);

    expect(await screen.findByText("本月至今預估收益")).toBeInTheDocument();
    // 總額（僅 Bits）與 Bits 卡同為 $10.00
    expect(screen.getAllByText("$10.00")).toHaveLength(2);
    expect(screen.getByText("目前無法折算本月訂閱收益，總額僅含 Bits。")).toBeInTheDocument();
    expect(screen.getAllByText("—")).toHaveLength(3);
    expect(screen.queryByTestId("pie-chart")).not.toBeInTheDocument();
  });

  // 從未同步過訂閱：後端各欄回 0 只是佔位，不可顯示成 0 位訂閱者。
  // 缺欄（舊後端）與同步過的 0 人都照常顯示數字
  it.each([
    ["dashes when subscriptions were never synced", { hasSnapshot: false }, "—", "—"],
    ["zeros when a snapshot really has no subscribers", { hasSnapshot: true }, "0", "$0.00"],
    ["zeros when the backend omits hasSnapshot", {}, "0", "$0.00"],
  ])("shows %s", async (_label, snapshotFlag, count, rate) => {
    mockHttpClient.mockResolvedValue({
      subscriptions: {
        ...snapshotFlag,
        current: 0,
        estimatedMonthlyRevenue: 0,
        tier1: 0,
        tier2: 0,
        tier3: 0,
      },
      bits: { totalBits: 1000, estimatedRevenue: 10, eventCount: 5 },
      totalEstimatedRevenue: 10,
      monthToDate: {
        startDate: "2026-04-01",
        endDate: "2026-04-01",
        days: 1,
        snapshotDays: 0,
        subscriptionRevenue: null,
        totalRevenue: 10,
      },
    });

    render(<RevenueOverview />);

    expect(await screen.findByText("本月至今預估收益")).toBeInTheDocument();
    const valueOf = (label: string) =>
      screen.getByText(label).closest("div")?.lastElementChild?.textContent;
    expect(["訂閱總數", "Tier 1", "Tier 2", "Tier 3"].map(valueOf)).toEqual([
      count,
      count,
      count,
      count,
    ]);
    expect(valueOf("月費率（最新快照）")).toBe(rate);
  });

  // 防禦分支：正式環境 null 會被 isRevenueOverview 擋成 INVALID_RESPONSE，
  // 此案 mock 跳過 validate，只鎖 !data 時的 noData 文案不被拆分改掉。
  it("shows noData for a null payload (defensive branch, validate bypassed by mock)", async () => {
    mockHttpClient.mockResolvedValue(null);

    render(<RevenueOverview />);

    expect(await screen.findByText("尚無收益數據")).toBeInTheDocument();
    // noData 空狀態不播報
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("API 錯誤走 alert 槽位播報（ACJ）", async () => {
    mockHttpClient.mockRejectedValue(Object.assign(new Error("Failed"), { status: 500 }));

    render(<RevenueOverview />);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("伺服器發生錯誤，請稍後再試。");
  });
});
