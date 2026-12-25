import { render as rtlRender, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { BitsStats } from "../BitsStats";

const mockHttpClient = jest.fn();

jest.mock("@/lib/api/httpClient", () => ({
  httpClient: (...args: unknown[]) => mockHttpClient(...args),
  fetchWithRefresh: jest.fn(),
}));

// 第 6 輪審查 VQ（ARC-6）：元件改 useQuery，render 需 QueryClientProvider
// （每次 render 新 client，避免快取跨測試外洩）。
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

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

jest.mock("@/components/charts/SafeResponsiveContainer", () => ({
  SafeResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock("recharts", () => ({
  BarChart: () => <div data-testid="bits-chart" />,
  Bar: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
}));

function httpError(status = 500) {
  return Object.assign(new Error("Failed to fetch"), { status });
}

describe("BitsStats", () => {
  beforeEach(() => {
    mockHttpClient.mockReset();
  });

  // 第 6 輪審查 BO N3：上一次失敗後重新抓取成功，錯誤畫面要清掉
  it("clears a previous error when refetching succeeds", async () => {
    mockHttpClient.mockRejectedValue(httpError());
    const { rerender } = render(<BitsStats days={30} />);
    expect(await screen.findByText("Failed to load bits data")).toBeInTheDocument();

    mockHttpClient.mockReset();
    mockHttpClient.mockImplementation(async (url: string) =>
      url.includes("top-supporters")
        ? []
        : [{ date: "2026-03-10", totalBits: 100, estimatedRevenue: 1, eventCount: 2 }]
    );
    rerender(<BitsStats days={7} />);

    // loading 期間錯誤也會被隱藏，所以要等到真正渲染出資料畫面再檢查
    expect(await screen.findByText("totalBits")).toBeInTheDocument();
    expect(screen.queryByText("Failed to load bits data")).not.toBeInTheDocument();
    expect(mockHttpClient).toHaveBeenCalledWith(
      "/api/streamer/revenue/bits?days=7",
      expect.objectContaining({ timeout: 30_000, signal: expect.any(AbortSignal) })
    );
  });
});
