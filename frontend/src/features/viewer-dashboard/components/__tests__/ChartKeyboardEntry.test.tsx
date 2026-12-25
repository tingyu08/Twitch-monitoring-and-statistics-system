import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { InteractionBreakdownChart } from "../InteractionBreakdownChart";
import { ViewerTrendsChart } from "../ViewerTrendsChart";
import type { ViewerTrendPoint } from "@/lib/api/viewer";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

jest.mock("@/components/charts/SafeResponsiveContainer", () => ({
  SafeResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock("recharts", () => ({
  LineChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Line: () => null,
  PieChart: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Pie: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Cell: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
  Legend: () => null,
}));

function point(date: string): ViewerTrendPoint {
  return {
    date: `${date}T12:00:00.000Z`,
    title: `stream-${date}`,
    avgViewers: 10,
    peakViewers: 20,
    durationHours: 2,
    category: "game",
  };
}

// 第 6 輪審查 AAS：圖表開啟點補鍵盤入口（趨勢圖 select+按鈕、
// 互動圓餅 sr-only 按鈕列），文案沿用既有 key。
describe("chart keyboard entry (AAS)", () => {
  it("opens the selected day from ViewerTrendsChart via select + button", async () => {
    const user = userEvent.setup();
    const onDayClick = jest.fn();
    render(
      <ViewerTrendsChart
        data={[point("2026-03-08"), point("2026-03-09"), point("2026-03-10")]}
        onDayClick={onDayClick}
      />
    );

    const select = screen.getByRole("combobox", { name: "charts.viewerTrends" });
    // 預設最新一天
    expect(select).toHaveValue("2026-03-10");

    await user.selectOptions(select, "2026-03-08");
    // onChange 不直接開啟
    expect(onDayClick).not.toHaveBeenCalled();

    const openButton = screen.getByRole("button", {
      name: "2026-03-08 charts.clickForDetails",
    });
    openButton.focus();
    await user.keyboard("{Enter}");
    expect(onDayClick).toHaveBeenCalledTimes(1);
    expect(onDayClick.mock.calls[0][1]).toBe("2026-03-08");
    expect(onDayClick.mock.calls[0][0]).toHaveLength(1);
  });

  it("renders no keyboard entry without a day click handler", () => {
    render(<ViewerTrendsChart data={[point("2026-03-10")]} />);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /charts\.clickForDetails/ })
    ).not.toBeInTheDocument();
  });

  it("opens the interaction detail from the keyboard button list", async () => {
    const user = userEvent.setup();
    render(
      <InteractionBreakdownChart
        data={{
          chatMessages: 100,
          subscriptions: 5,
          cheers: 0,
          giftSubs: 2,
          raids: 0,
          totalBits: 0,
        }}
      />
    );

    const group = screen.getByRole("group", { name: "stats.interactionParams" });
    const describedBy = group.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)).toHaveTextContent("stats.clickToView");

    const chatButton = screen.getByRole("button", { name: "stats.interactionTypes.chat" });
    chatButton.focus();
    await user.keyboard("{Enter}");
    expect(
      await screen.findByRole("dialog", { name: "stats.interactionModal.chatName" })
    ).toBeInTheDocument();
  });

  it("only lists interaction types with data", () => {
    render(
      <InteractionBreakdownChart
        data={{
          chatMessages: 100,
          subscriptions: 0,
          cheers: 0,
          giftSubs: 0,
          raids: 0,
          totalBits: 0,
        }}
      />
    );
    expect(screen.getByRole("button", { name: "stats.interactionTypes.chat" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "stats.interactionTypes.sub" })
    ).not.toBeInTheDocument();
  });
});
