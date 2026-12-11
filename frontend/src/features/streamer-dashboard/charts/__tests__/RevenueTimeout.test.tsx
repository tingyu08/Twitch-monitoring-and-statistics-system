import { render, screen } from "@testing-library/react";

import { BitsStats } from "../BitsStats";
import { RevenueOverview } from "../RevenueOverview";
import { SubscriptionStats } from "../SubscriptionStats";

const mockFetchWithRefresh = jest.fn();

jest.mock("@/lib/api/httpClient", () => ({
  fetchWithRefresh: (...args: unknown[]) => mockFetchWithRefresh(...args),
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
function timeoutResponse() {
  return {
    ok: false,
    status: 504,
    json: async () => ({ error: "Revenue query timeout", code: "QUERY_TIMEOUT" }),
  } as unknown as Response;
}

describe("revenue charts on 504 QUERY_TIMEOUT", () => {
  beforeEach(() => {
    mockFetchWithRefresh.mockReset();
    mockFetchWithRefresh.mockImplementation(async (url: string) =>
      url.includes("top-supporters")
        ? ({ ok: true, status: 200, json: async () => [] } as unknown as Response)
        : timeoutResponse()
    );
  });

  it("RevenueOverview shows the error state", async () => {
    render(<RevenueOverview />);
    expect(await screen.findByText("Failed to load revenue overview")).toBeInTheDocument();
    expect(screen.queryByText("totalEstRevenue")).not.toBeInTheDocument();
  });

  // 第 6 輪審查 BU：後端逾時但有真舊值時回 200 + stale: true，要顯示提示
  it("RevenueOverview shows a stale hint when backend marks data stale", async () => {
    mockFetchWithRefresh.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        subscriptions: { current: 1, estimatedMonthlyRevenue: 2, tier1: 1, tier2: 0, tier3: 0 },
        bits: { totalBits: 0, estimatedRevenue: 0, eventCount: 0 },
        totalEstimatedRevenue: 2,
        stale: true,
      }),
    } as unknown as Response);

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
