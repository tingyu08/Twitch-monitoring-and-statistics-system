import { render as rtlRender, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { BitsStats } from "../BitsStats";
import zhMessages from "../../../../../messages/zh-TW.json";

const mockHttpClient = jest.fn();

jest.mock("@/lib/api/httpClient", () => ({
  httpClient: (...args: unknown[]) => mockHttpClient(...args),
  fetchWithRefresh: jest.fn(),
}));

// 元件改 useQuery，render 需 QueryClientProvider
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

// recharts mock 暴露 props（data/dataKey/tickFormatter/formatter 結果），
// 只渲染空 div 的話 formatter 永遠不會被呼叫、改壞也不會紅。
jest.mock("recharts", () => ({
  BarChart: ({ data, children }: { data: unknown; children: React.ReactNode }) => (
    <div data-testid="bits-chart" data-points={JSON.stringify(data)}>
      {children}
    </div>
  ),
  Bar: ({ dataKey, fill }: { dataKey: string; fill: string }) => (
    <div data-testid="bits-bar" data-datakey={dataKey} data-fill={fill} />
  ),
  XAxis: ({ tickFormatter }: { tickFormatter: (value: string) => string }) => (
    <div data-testid="bits-xaxis" data-tick={tickFormatter("2026-03-10")} />
  ),
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: ({ formatter }: { formatter: (value?: number) => unknown }) => (
    <div
      data-testid="bits-tooltip"
      data-formatted={JSON.stringify(formatter(1234))}
      data-formatted-empty={JSON.stringify(formatter(undefined))}
    />
  ),
}));

function httpError(status = 500) {
  return Object.assign(new Error("Failed to fetch"), { status });
}

const SERVER_ERROR = "伺服器發生錯誤，請稍後再試。";

describe("BitsStats", () => {
  beforeEach(() => {
    mockHttpClient.mockReset();
  });

  // 上一次失敗後重新抓取成功，錯誤畫面要清掉
  it("clears a previous error when refetching succeeds", async () => {
    mockHttpClient.mockRejectedValue(httpError());
    const { rerender } = render(<BitsStats days={30} />);
    // 錯誤走 alert 槽位播報
    expect(await screen.findByRole("alert")).toHaveTextContent(SERVER_ERROR);

    mockHttpClient.mockReset();
    mockHttpClient.mockImplementation(async (url: string) =>
      url.includes("top-supporters")
        ? []
        : [{ date: "2026-03-10", totalBits: 100, estimatedRevenue: 1, eventCount: 2 }]
    );
    rerender(<BitsStats days={7} />);

    // loading 期間錯誤也會被隱藏，所以要等到真正渲染出資料畫面再檢查
    expect(await screen.findByText("Bits 總數")).toBeInTheDocument();
    expect(screen.queryByText(SERVER_ERROR)).not.toBeInTheDocument();
    // 恢復後 role 不殘留在面板上
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mockHttpClient).toHaveBeenCalledWith(
      "/api/streamer/revenue/bits?days=7",
      expect.objectContaining({ timeout: 30_000, signal: expect.any(AbortSignal) })
    );
  });

  // 特徵測試：摘要三值格式與贊助者排行（拆分前先鎖，拆後不改仍綠）。
  // 數值刻意 >= 1000：只有 totalBits 有千分位，totalEvents/eventCount 沒有。
  it("renders summary values, unsorted supporters with rank badges, and chart props", async () => {
    const bitsData = [
      { date: "2026-03-10", totalBits: 1234, estimatedRevenue: 12.34, eventCount: 1000 },
      { date: "2026-03-11", totalBits: 2000, estimatedRevenue: 20, eventCount: 234 },
    ];
    // 未排序輸入：元件不重排，徽章顏色照位置（0 金/1 銀/2 銅/3+ 灰）
    const supporters = [
      { userName: "alpha", totalBits: 500, eventCount: 1234 },
      { userName: "bravo", totalBits: 9999, eventCount: 10 },
      { userName: "charlie", totalBits: 300, eventCount: 3 },
      { userName: "delta", totalBits: 200, eventCount: 2 },
    ];
    mockHttpClient.mockImplementation(async (url: string) =>
      url.includes("top-supporters") ? supporters : bitsData
    );

    const { container } = render(<BitsStats days={30} />);

    expect(await screen.findByText("Bits 總數")).toBeInTheDocument();
    expect(screen.getByText("3,234")).toBeInTheDocument();
    expect(screen.getByText("$32.34")).toBeInTheDocument();
    // totalEvents 1234 無千分位；supporter alpha 的 eventCount 也是 1234
    expect(screen.getAllByText("1234")).toHaveLength(1);
    expect(screen.getByText("1234 次")).toBeInTheDocument();

    const names = supporters.map((s) => screen.getByText(s.userName));
    // DOM 順序與輸入一致（不重排）
    for (let i = 1; i < names.length; i += 1) {
      expect(
        names[i - 1]!.compareDocumentPosition(names[i]!) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    }
    expect(screen.getByText("9,999 Bits")).toBeInTheDocument();
    const badgeClasses = ["bg-yellow-500", "bg-gray-400", "bg-orange-700", "bg-gray-600"];
    badgeClasses.forEach((cls, index) => {
      expect(screen.getByText(String(index + 1))).toHaveClass(cls);
    });

    const chart = screen.getByTestId("bits-chart");
    expect(JSON.parse(chart.getAttribute("data-points") ?? "[]")).toEqual(bitsData);
    expect(screen.getByTestId("bits-bar")).toHaveAttribute("data-datakey", "totalBits");
    expect(screen.getByTestId("bits-bar")).toHaveAttribute("data-fill", "#F97316");
    expect(screen.getByTestId("bits-xaxis")).toHaveAttribute("data-tick", "03-10");
    expect(screen.getByTestId("bits-tooltip")).toHaveAttribute(
      "data-formatted",
      JSON.stringify(["1,234", "Bits"])
    );
    expect(screen.getByTestId("bits-tooltip")).toHaveAttribute(
      "data-formatted-empty",
      JSON.stringify(["0", "Bits"])
    );
    expect(container.querySelector(".animate-spin")).not.toBeInTheDocument();
  });

  it("renders empty states and zero summary when both queries return empty", async () => {
    mockHttpClient.mockResolvedValue([]);

    render(<BitsStats days={30} />);

    expect(await screen.findByText("尚無 Bits 數據")).toBeInTheDocument();
    expect(screen.getByText("此期間尚無贊助者")).toBeInTheDocument();
    // 排行標題標期間，且請求帶 days（與每日圖同期間，非全歷史）
    expect(screen.getByText("Top 贊助者（近 30 天）")).toBeInTheDocument();
    expect(mockHttpClient).toHaveBeenCalledWith(
      "/api/streamer/revenue/top-supporters?limit=5&days=30",
      expect.objectContaining({ timeout: 30_000 })
    );
    expect(screen.queryByTestId("bits-chart")).not.toBeInTheDocument();
    expect(screen.getByText("$0.00")).toBeInTheDocument();
    // Bits 以 totalBits * 0.01 全額計算，只有訂閱打五折，頁尾不可寫成整體 50%
    expect(
      screen.getByText(/訂閱以標準 50% 分潤計算，Bits 以每個 0\.01 美元全額計算/)
    ).toBeInTheDocument();
  });

  it("shows the error state when only supporters fail", async () => {
    mockHttpClient.mockImplementation(async (url: string) => {
      if (url.includes("top-supporters")) throw httpError(404);
      return [{ date: "2026-03-10", totalBits: 100, estimatedRevenue: 1, eventCount: 2 }];
    });

    render(<BitsStats days={30} />);

    expect(await screen.findByText("找不到請求的資料。")).toBeInTheDocument();
    expect(screen.queryByText("Bits 總數")).not.toBeInTheDocument();
  });

  it("prefers the bits error when both queries fail", async () => {
    mockHttpClient.mockImplementation(async (url: string) => {
      throw httpError(url.includes("top-supporters") ? 404 : 500);
    });

    render(<BitsStats days={30} />);

    expect(await screen.findByText(SERVER_ERROR)).toBeInTheDocument();
    expect(screen.queryByText("找不到請求的資料。")).not.toBeInTheDocument();
  });

  // 後端無名贊助者 userName 一律 "Unknown"，兩位同名時 key 不可重複
  it("renders two Unknown supporters without duplicate key warnings", async () => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockHttpClient.mockImplementation(async (url: string) =>
        url.includes("top-supporters")
          ? [
              { userName: "Unknown", totalBits: 500, eventCount: 3 },
              { userName: "Unknown", totalBits: 300, eventCount: 2 },
            ]
          : [{ date: "2026-03-10", totalBits: 800, estimatedRevenue: 8, eventCount: 5 }]
      );

      render(<BitsStats days={30} />);

      expect(await screen.findAllByText("Unknown")).toHaveLength(2);
      expect(screen.getByText("500 Bits")).toBeInTheDocument();
      expect(screen.getByText("300 Bits")).toBeInTheDocument();
      const duplicateKeyWarnings = consoleError.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === "string" && arg.includes("same key"))
      );
      expect(duplicateKeyWarnings).toEqual([]);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("keeps the spinner while one query is pending even if the other failed", async () => {
    mockHttpClient.mockImplementation((url: string) => {
      if (url.includes("top-supporters")) return Promise.reject(httpError());
      return new Promise(() => {});
    });

    const { container } = render(<BitsStats days={30} />);

    await waitFor(() => expect(mockHttpClient).toHaveBeenCalledTimes(2));
    expect(container.querySelector(".animate-spin")).toBeInTheDocument();
    expect(screen.queryByText(SERVER_ERROR)).not.toBeInTheDocument();
  });
});
