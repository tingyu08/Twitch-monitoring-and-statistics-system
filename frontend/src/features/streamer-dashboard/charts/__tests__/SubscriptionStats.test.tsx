import { render as rtlRender, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { SubscriptionStats } from "../SubscriptionStats";
import zhMessages from "../../../../../messages/zh-TW.json";

const mockHttpClient = jest.fn();

jest.mock("@/lib/api/httpClient", () => ({
  httpClient: (...args: unknown[]) => mockHttpClient(...args),
  fetchWithRefresh: jest.fn(),
}));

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

// AAW：翻譯 mock 用真 zh-TW 文案代入（比照 BitsStats.test）。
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

jest.mock("recharts", () => ({
  BarChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Bar: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  // ADA：Legend mock 真呼叫 formatter，鎖圖例文字色覆寫
  Legend: ({ formatter }: { formatter?: (value: string) => React.ReactNode }) => (
    <div data-testid="legend">{formatter?.("Tier 1")}</div>
  ),
}));

const SERVER_ERROR = "伺服器發生錯誤，請稍後再試。";

describe("SubscriptionStats", () => {
  beforeEach(() => {
    mockHttpClient.mockReset();
  });

  // ACJ：面板自身 API 錯誤原無 role 不播報，改走 alert 槽位；
  // 恢復後 role 不殘留。
  it("API 錯誤走 alert 槽位播報、恢復後消失", async () => {
    mockHttpClient.mockRejectedValue(Object.assign(new Error("Failed"), { status: 500 }));
    const { rerender } = render(<SubscriptionStats days={30} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(SERVER_ERROR);

    mockHttpClient.mockReset();
    mockHttpClient.mockResolvedValue([]);
    rerender(<SubscriptionStats days={7} />);

    expect(await screen.findByText("尚無訂閱數據")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // ADA：圖例預設用序列色當文字色（Tier 3 約 2.33 不過 AA），
  // formatter 須覆寫為淺色（比照 RevenueOverview）
  it("Legend formatter 覆寫圖例文字色", async () => {
    mockHttpClient.mockResolvedValue([
      {
        date: "2026-03-01",
        tier1Count: 1,
        tier2Count: 0,
        tier3Count: 0,
        totalSubscribers: 1,
        estimatedRevenue: 5,
      },
    ]);
    render(<SubscriptionStats days={30} />);
    const legendText = await screen.findByText("Tier 1");
    expect(legendText).toHaveStyle({ color: "#E5E7EB" });
  });
});
