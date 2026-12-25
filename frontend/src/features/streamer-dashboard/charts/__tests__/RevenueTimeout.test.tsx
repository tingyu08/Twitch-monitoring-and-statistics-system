import { render as rtlRender, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// 第 6 輪審查 VQ（ARC-6）：元件改 useQuery，render 需 QueryClientProvider。
function render(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

import { BitsStats } from "../BitsStats";
import { RevenueOverview } from "../RevenueOverview";
import { SubscriptionStats } from "../SubscriptionStats";

const mockHttpClient = jest.fn();

jest.mock("@/lib/api/httpClient", () => ({
  httpClient: (...args: unknown[]) => mockHttpClient(...args),
  fetchWithRefresh: jest.fn(),
}));

jest.mock("@/lib/api/getApiUrl", () => ({
  getApiUrl: (path: string) => path,
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

jest.mock("@/components/charts/SafeResponsiveContainer", () => ({
  SafeResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock("recharts", () => ({
  BarChart: () => null,
  Bar: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  Legend: () => null,
  PieChart: () => null,
  Pie: () => null,
  Cell: () => null,
}));

// 第 6 輪審查 BS：後端逾時改回 504 + QUERY_TIMEOUT，三個收益元件都要顯示錯誤，
// 不能顯示成「0 收入 / 沒有資料」。
function timeoutError() {
  return Object.assign(new Error("Revenue query timeout"), {
    status: 504,
    code: "QUERY_TIMEOUT",
  });
}

describe("revenue charts on 504 QUERY_TIMEOUT", () => {
  beforeEach(() => {
    mockHttpClient.mockReset();
    mockHttpClient.mockImplementation(async (url: string) => {
      if (url.includes("top-supporters")) return [];
      throw timeoutError();
    });
  });

  it("RevenueOverview shows the error state", async () => {
    render(<RevenueOverview />);
    expect(await screen.findByText("Failed to load revenue overview")).toBeInTheDocument();
    expect(screen.queryByText("totalEstRevenue")).not.toBeInTheDocument();
  });

  // 第 6 輪審查 BU：後端逾時但有真舊值時回 200 + stale: true，要顯示提示
  it("RevenueOverview shows a stale hint when backend marks data stale", async () => {
    mockHttpClient.mockResolvedValue({
      subscriptions: { current: 1, estimatedMonthlyRevenue: 2, tier1: 1, tier2: 0, tier3: 0 },
      bits: { totalBits: 0, estimatedRevenue: 0, eventCount: 0 },
      totalEstimatedRevenue: 2,
      stale: true,
    });

    render(<RevenueOverview />);
    expect(await screen.findByRole("status")).toHaveTextContent("staleOverview");
  });

  it("SubscriptionStats shows the error state instead of the empty state", async () => {
    render(<SubscriptionStats days={30} />);
    expect(await screen.findByText("Failed to load subscription data")).toBeInTheDocument();
    expect(screen.queryByText("noSubData")).not.toBeInTheDocument();
  });

  it("BitsStats shows the error state", async () => {
    render(<BitsStats days={30} />);
    expect(await screen.findByText("Failed to load bits data")).toBeInTheDocument();
    expect(screen.queryByText("totalBits")).not.toBeInTheDocument();
  });
});
