import { render, screen } from "@testing-library/react";

import { MessageTrendChart } from "../MessageTrendChart";
import { InteractionBreakdownChart } from "../InteractionBreakdownChart";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
jest.mock("@/components/charts/SafeResponsiveContainer", () => ({
  SafeResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
jest.mock("recharts", () => ({
  BarChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Bar: () => null,
  PieChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Pie: () => null,
  Cell: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
  CartesianGrid: () => null,
  Legend: () => null,
}));

// 第 6 輪審查 ABX：無資料空狀態同有資料卡片高 466（原 350），與
// dynamic loading fallback 三方一致；無留言 viewer 兩圖皆空時
// 不再把下方內容上移。jsdom 只能鎖 class，算式見元件註解。
describe("Message/Interaction 空狀態高度 (ABX)", () => {
  it("MessageTrendChart 無資料空狀態高 466", () => {
    render(<MessageTrendChart data={[]} />);
    expect(screen.getByText("noTrendData").parentElement).toHaveClass(
      "h-[466px]",
      "bg-card",
      "border-border"
    );
  });

  it("InteractionBreakdownChart 無互動空狀態高 466", () => {
    render(
      <InteractionBreakdownChart
        data={{ chatMessages: 0, subscriptions: 0, cheers: 0, giftSubs: 0, raids: 0 } as never}
      />
    );
    expect(screen.getByText("stats.noInteractionData").parentElement).toHaveClass(
      "h-[466px]",
      "bg-card",
      "border-border"
    );
  });
});
