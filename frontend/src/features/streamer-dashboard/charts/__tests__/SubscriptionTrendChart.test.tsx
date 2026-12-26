import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { SubscriptionTrendChart } from "../SubscriptionTrendChart";
import zhMessages from "../../../../../messages/zh-TW.json";

// 第 6 輪審查 ABP：圖例切換原為滑鼠專用，補 sr-only 鍵盤入口後的新測試檔。
// 用真 zh-TW 文案＋namespace 感知 mock（全域 mock 不分 namespace，
// streamer.subTrends 取錯 namespace 也會綠，比照 DateRangePicker.i18n）。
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
  useLocale: () => "zh-TW",
}));

jest.mock("@/components/charts/SafeResponsiveContainer", () => ({
  SafeResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="safe-responsive-container">{children}</div>
  ),
}));

// Legend mock：暴露 onClick（模擬圖例點擊）並實際呼叫 formatter，
// 讓測試能驗鍵盤切換後圖例的 line-through 回饋；Line 暴露 hide prop。
jest.mock("recharts", () => ({
  LineChart: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="line-chart">{children}</div>
  ),
  Line: ({ dataKey, hide }: { dataKey: string; hide?: boolean }) => (
    <div data-testid={`line-${dataKey}`} data-hide={String(Boolean(hide))} />
  ),
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  Legend: ({
    onClick,
    formatter,
  }: {
    onClick?: (e: { dataKey?: unknown }) => void;
    formatter?: (value: string, entry: { payload?: { dataKey?: string } }) => React.ReactNode;
  }) => (
    <div>
      {[
        { key: "subsTotal", label: "訂閱總數" },
        { key: "subsDelta", label: "淨變化" },
      ].map(({ key, label }) => (
        <span key={key}>
          <button type="button" onClick={() => onClick?.({ dataKey: key })}>
            {`legend-${key}`}
          </button>
          {formatter?.(label, { payload: { dataKey: key } })}
        </span>
      ))}
    </div>
  ),
}));

const mockData = [
  { date: "2025-12-01", subsTotal: 100, subsDelta: 5 },
  { date: "2025-12-02", subsTotal: 110, subsDelta: 10 },
];

describe("SubscriptionTrendChart legend keyboard entry (ABP)", () => {
  it("exposes sr-only toggle buttons named by the section title group", () => {
    render(<SubscriptionTrendChart data={mockData} />);

    const group = screen.getByRole("group", { name: "訂閱數趨勢" });
    // 說明指向 tip 文案（不含 💡 的 span）
    const describedBy = group.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)?.textContent).toContain(
      "點擊圖例可顯示/隱藏對應線條"
    );

    const total = within(group).getByRole("button", { name: "訂閱總數" });
    const delta = within(group).getByRole("button", { name: "淨變化" });
    expect(total).toHaveAttribute("aria-pressed", "true");
    expect(delta).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("line-subsTotal")).toHaveAttribute("data-hide", "false");
    expect(screen.getByTestId("line-subsDelta")).toHaveAttribute("data-hide", "false");
  });

  it("toggles only the matching line via keyboard and syncs legend styling", async () => {
    const user = userEvent.setup();
    render(<SubscriptionTrendChart data={mockData} />);

    const group = screen.getByRole("group", { name: "訂閱數趨勢" });
    const total = within(group).getByRole("button", { name: "訂閱總數" });
    const delta = within(group).getByRole("button", { name: "淨變化" });

    total.focus();
    await user.keyboard("{Enter}");
    expect(total).toHaveAttribute("aria-pressed", "false");
    expect(delta).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("line-subsTotal")).toHaveAttribute("data-hide", "true");
    expect(screen.getByTestId("line-subsDelta")).toHaveAttribute("data-hide", "false");
    // 明眼鍵盤使用者靠圖例 line-through 看狀態
    expect(screen.getByText("訂閱總數", { selector: "span" })).toHaveStyle({
      textDecoration: "line-through",
    });
    expect(screen.getByText("淨變化", { selector: "span" })).toHaveStyle({
      textDecoration: "none",
    });

    // Space 再按還原
    await user.keyboard(" ");
    expect(total).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("line-subsTotal")).toHaveAttribute("data-hide", "false");
  });

  it("legend click toggles sync back to the keyboard buttons", async () => {
    const user = userEvent.setup();
    render(<SubscriptionTrendChart data={mockData} />);

    const group = screen.getByRole("group", { name: "訂閱數趨勢" });
    const total = within(group).getByRole("button", { name: "訂閱總數" });
    const delta = within(group).getByRole("button", { name: "淨變化" });

    await user.click(screen.getByRole("button", { name: "legend-subsDelta" }));
    expect(delta).toHaveAttribute("aria-pressed", "false");
    expect(total).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("line-subsDelta")).toHaveAttribute("data-hide", "true");
    expect(screen.getByTestId("line-subsTotal")).toHaveAttribute("data-hide", "false");
  });
});

describe("SubscriptionTrendChart estimate badge (ABU)", () => {
  // ABU：⚠️ 舊 aria-label="estimate" 寫死英文；旁邊文字已走 i18n 完整
  // 表達，圖示改 aria-hidden 裝飾，避免 SR 重複唸估算。
  it("shows the i18n estimate text with a decorative warning icon", () => {
    render(<SubscriptionTrendChart data={mockData} range="90d" currentDataDays={30} isEstimated />);

    expect(screen.getByText("估算值（資料僅 30 天）")).toBeInTheDocument();
    const icon = screen.getByText("⚠️");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).not.toHaveAttribute("role");
    expect(icon).not.toHaveAttribute("aria-label");
    expect(screen.queryByRole("img", { name: "estimate" })).not.toBeInTheDocument();
    // ACA：淺色 amber-100 疊 amber-900/40 僅約 1.9:1，鎖淺/深 token 兩組，
    // 且不得殘留裸的舊 token（dark: 前綴不算裸 token，toHaveClass 精確比對）
    const badge = screen.getByText("估算值（資料僅 30 天）").parentElement;
    expect(badge).toHaveClass("bg-amber-50", "text-amber-800");
    expect(badge).toHaveClass("dark:bg-amber-900/40", "dark:text-amber-100");
    expect(badge).not.toHaveClass("bg-amber-900/40");
    expect(badge).not.toHaveClass("text-amber-100");
  });

  it("hides the badge with full 90 days of data or a shorter range", () => {
    const { rerender } = render(
      <SubscriptionTrendChart data={mockData} range="90d" currentDataDays={90} isEstimated />
    );
    expect(screen.queryByText(/估算值/)).not.toBeInTheDocument();

    rerender(
      <SubscriptionTrendChart data={mockData} range="30d" currentDataDays={10} isEstimated />
    );
    expect(screen.queryByText(/估算值/)).not.toBeInTheDocument();
  });
});
