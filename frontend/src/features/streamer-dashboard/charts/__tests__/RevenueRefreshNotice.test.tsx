import { act, render as rtlRender, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { BitsStats } from "../BitsStats";
import { RevenueOverview } from "../RevenueOverview";
import { SubscriptionStats } from "../SubscriptionStats";
import zhMessages from "../../../../../messages/zh-TW.json";

const mockHttpClient = jest.fn();

jest.mock("@/lib/api/httpClient", () => ({
  httpClient: (...args: unknown[]) => mockHttpClient(...args),
  fetchWithRefresh: jest.fn(),
}));

jest.mock("@/lib/api/getApiUrl", () => ({
  getApiUrl: (path: string) => path,
}));

// 翻譯 mock 用真 zh-TW 文案代入（比照其他 revenue 測試）。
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
  PieChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Pie: () => null,
  Cell: () => null,
  Tooltip: () => null,
  Legend: () => null,
  BarChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Bar: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
}));

function render(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const result = rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  return { ...result, client };
}

function httpError(status = 500) {
  return Object.assign(new Error("Failed to fetch"), { status });
}

const SERVER_ERROR = "伺服器發生錯誤，請稍後再試。";
const REFRESH_FAILED = `無法取得最新資料（${SERVER_ERROR}），目前顯示的內容可能不是最新。`;

const overviewData = {
  subscriptions: { current: 10, estimatedMonthlyRevenue: 50, tier1: 10, tier2: 0, tier3: 0 },
  bits: { totalBits: 100, estimatedRevenue: 1, eventCount: 2 },
  totalEstimatedRevenue: 51,
  monthToDate: {
    startDate: "2026-03-01",
    endDate: "2026-03-30",
    days: 30,
    snapshotDays: 30,
    subscriptionRevenue: 50,
    totalRevenue: 51,
  },
};

// 有資料時背景重抓失敗續顯舊資料＋status 提示（對齊 summary），
// 不再被錯誤卡蓋掉；連續失敗重抓期間清空文字才會再播。
describe("revenue 背景重抓失敗續顯（ACN）", () => {
  beforeEach(() => {
    mockHttpClient.mockReset();
  });

  it("overview 續顯資料、status 帶原因，重抓期間清空、再失敗重現", async () => {
    mockHttpClient.mockResolvedValue(overviewData);
    const { client } = render(<RevenueOverview />);
    expect(await screen.findByText("$51.00")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("");

    mockHttpClient.mockRejectedValue(httpError());
    await act(async () => {
      await client.refetchQueries();
    });
    expect(screen.getByText("$51.00")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(REFRESH_FAILED));

    // 第二次重抓：進行中文字清空（否則同文字不重播），失敗後重現
    let rejectRefetch: ((error: Error) => void) | undefined;
    mockHttpClient.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectRefetch = reject;
        })
    );
    let refetchPromise: Promise<unknown> | undefined;
    act(() => {
      refetchPromise = client.refetchQueries();
    });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(""));
    expect(screen.getByText("$51.00")).toBeInTheDocument();
    await act(async () => {
      rejectRefetch?.(httpError());
      await refetchPromise;
    });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(REFRESH_FAILED));
  });

  it("overview stale 徽章與更新失敗共用單一 status，更新失敗優先", async () => {
    mockHttpClient.mockResolvedValue({ ...overviewData, stale: true });
    const { client } = render(<RevenueOverview />);
    expect(await screen.findByRole("status")).toHaveTextContent(/最新查詢逾時/);

    mockHttpClient.mockRejectedValue(httpError());
    await act(async () => {
      await client.refetchQueries();
    });
    const statuses = screen.getAllByRole("status");
    expect(statuses).toHaveLength(1);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(REFRESH_FAILED));
  });

  it("subscriptions 有資料續顯＋提示；空陣列快取失敗維持錯誤卡", async () => {
    mockHttpClient.mockResolvedValue([
      { date: "2026-03-10", totalSubscribers: 42, tier1Count: 42, tier2Count: 0, tier3Count: 0 },
    ]);
    const { client, unmount } = render(<SubscriptionStats days={30} />);
    expect(await screen.findByText("42")).toBeInTheDocument();

    mockHttpClient.mockRejectedValue(httpError());
    await act(async () => {
      await client.refetchQueries();
    });
    expect(screen.getByText("42")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(REFRESH_FAILED));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    unmount();

    // 快取空陣列：無內容可保護，背景失敗維持錯誤卡
    mockHttpClient.mockReset();
    mockHttpClient.mockResolvedValue([]);
    const second = render(<SubscriptionStats days={30} />);
    expect(await screen.findByText("尚無訂閱數據")).toBeInTheDocument();
    mockHttpClient.mockRejectedValue(httpError());
    await act(async () => {
      await second.client.refetchQueries();
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(SERVER_ERROR);
    expect(screen.queryByText("尚無訂閱數據")).not.toBeInTheDocument();
  });

  it("bits 單支背景失敗續顯＋提示；supporters 首次失敗文案取 supporters", async () => {
    mockHttpClient.mockImplementation(async (url: string) =>
      url.includes("top-supporters")
        ? [{ userName: "Fan", totalBits: 500, eventCount: 3 }]
        : [{ date: "2026-03-10", totalBits: 800, estimatedRevenue: 8, eventCount: 5 }]
    );
    const { client, unmount } = render(<BitsStats days={30} />);
    expect(await screen.findByText("Fan")).toBeInTheDocument();

    // supporters 背景失敗、bits 成功：續顯兩者＋提示
    mockHttpClient.mockImplementation(async (url: string) => {
      if (url.includes("top-supporters")) throw httpError();
      return [{ date: "2026-03-10", totalBits: 900, estimatedRevenue: 9, eventCount: 6 }];
    });
    await act(async () => {
      await client.refetchQueries();
    });
    expect(screen.getByText("Fan")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(REFRESH_FAILED));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    unmount();

    // bits 背景錯誤（有快取）＋ supporters 首次失敗（無快取）：
    // 錯誤卡文案須取擋住畫面的 supporters，不是 bits 背景錯誤。
    // 以新 client 先讓 bits 成功、supporters 懸置，再切換失敗。
    let rejectSupporters: ((error: Error) => void) | undefined;
    mockHttpClient.mockReset();
    mockHttpClient.mockImplementation((url: string) => {
      if (url.includes("top-supporters")) {
        return new Promise((_resolve, reject) => {
          rejectSupporters = reject;
        });
      }
      return Promise.resolve([
        { date: "2026-03-10", totalBits: 800, estimatedRevenue: 8, eventCount: 5 },
      ]);
    });
    const second = render(<BitsStats days={30} />);
    await waitFor(() => expect(mockHttpClient).toHaveBeenCalledTimes(2));
    // bits 背景重抓失敗（保留快取），supporters 仍懸置
    mockHttpClient.mockImplementation(async (url: string) => {
      if (url.includes("top-supporters")) throw httpError(404);
      throw httpError(500);
    });
    await act(async () => {
      await second.client.refetchQueries({ queryKey: ["streamer", "revenue", "bits"] });
    });
    await act(async () => {
      rejectSupporters?.(httpError(404));
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("找不到請求的資料。");
  });
});
