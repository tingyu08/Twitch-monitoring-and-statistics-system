import { render, screen } from "@testing-library/react";

import { BitsStats } from "../BitsStats";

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
  BarChart: () => <div data-testid="bits-chart" />,
  Bar: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
}));

function jsonResponse(body: unknown, ok = true) {
  return { ok, json: async () => body } as unknown as Response;
}

describe("BitsStats", () => {
  beforeEach(() => {
    mockFetchWithRefresh.mockReset();
  });

  // 第 6 輪審查 BO N3：上一次失敗後重新抓取成功，錯誤畫面要清掉
  it("clears a previous error when refetching succeeds", async () => {
    mockFetchWithRefresh.mockResolvedValue(jsonResponse({}, false));
    const { rerender } = render(<BitsStats days={30} />);
    expect(await screen.findByText("Failed to load bits data")).toBeInTheDocument();

    mockFetchWithRefresh.mockReset();
    mockFetchWithRefresh.mockImplementation(async (url: string) =>
      url.includes("top-supporters")
        ? jsonResponse([])
        : jsonResponse([{ date: "2026-03-10", totalBits: 100, estimatedRevenue: 1, eventCount: 2 }])
    );
    rerender(<BitsStats days={7} />);

    // loading 期間錯誤也會被隱藏，所以要等到真正渲染出資料畫面再檢查
    expect(await screen.findByText("totalBits")).toBeInTheDocument();
    expect(screen.queryByText("Failed to load bits data")).not.toBeInTheDocument();
    expect(mockFetchWithRefresh).toHaveBeenCalledWith(
      "/api/streamer/revenue/bits?days=7",
      expect.any(Object)
    );
  });
});
