/**
 * 足跡儀表板統計卡片的真 render 測試。
 *
 * 這八張卡以前逐檔覆蓋基準為 0（只在 FootprintDashboard 測試被
 * mock 掉，props 有傳對但卡片本體從未 render）；這裡以真 props
 * render 並斷言換算後的數值文字，分支（count=0、month=null、
 * current=0、badges 空陣列）各補一案。翻譯 mock 把參數一併輸出
 * （key:{...}），換算錯（例如 count=0 算出 NaN）會被斷言抓到，
 * 不鎖真文案。
 */
import { act, render, screen } from "@testing-library/react";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
  useLocale: () => "en",
}));

import { AvgSessionCard } from "../cards/AvgSessionCard";
import { BadgesCard } from "../cards/BadgesCard";
import { MostActiveMonthCard } from "../cards/MostActiveMonthCard";
import { RadarChartCard } from "../cards/RadarChartCard";
import { RankingCard } from "../cards/RankingCard";
import { StreakCard } from "../cards/StreakCard";
import { TotalMessagesCard } from "../cards/TotalMessagesCard";
import { TotalWatchTimeCard } from "../cards/TotalWatchTimeCard";
import { TrackingDaysCard } from "../cards/TrackingDaysCard";

describe("viewer dashboard cards", () => {
  it("TotalWatchTimeCard 把分鐘換算成小時（一位小數）", () => {
    render(<TotalWatchTimeCard minutes={6150} />);
    expect(screen.getByText("102.5")).toBeInTheDocument();
    expect(screen.getByText("totalWatchHours")).toBeInTheDocument();
    expect(screen.getByText('accumulatedMinutes:{"minutes":"6,150"}')).toBeInTheDocument();
  });

  // 卡片預設高一列，標題以下最多放得下一行時數加三行小字，時數放大或
  // 多佔行，推估說明就可能被下一列卡片蓋住；實際遮擋由
  // e2e/viewer-footprint.spec.ts 驗證，這裡擋排版退回舊寫法
  it("TotalWatchTimeCard 時數不留額外行高，窄卡片收起分鐘數、保留推估說明", () => {
    render(<TotalWatchTimeCard minutes={6150} />);
    expect(screen.getByText("102.5")).toHaveClass("text-2xl", "leading-none");
    expect(screen.getByText("102.5")).not.toHaveClass("lg:text-4xl");
    expect(screen.getByText("hours")).toHaveClass("leading-none");

    // 依卡片寬度收合，外層少了 @container 分鐘數會永遠隱藏
    const minutes = screen.getByText('accumulatedMinutes:{"minutes":"6,150"}');
    expect(minutes).toHaveClass("hidden", "@[12rem]:block");
    expect(minutes.parentElement).toHaveClass("@container");
    expect(screen.getByText("watchTimeEstimateNote")).not.toHaveClass("hidden");
  });

  it("AvgSessionCard 顯示平均分鐘", () => {
    render(<AvgSessionCard minutes={87} />);
    expect(screen.getByText("87")).toBeInTheDocument();
    expect(screen.getByText("avgSession")).toBeInTheDocument();
  });

  it("TotalMessagesCard 顯示千分位總數", () => {
    render(<TotalMessagesCard count={12345} chatCount={6173} />);
    expect(screen.getByText("12,345")).toBeInTheDocument();
    expect(screen.getByText('chatRatio:{"percent":50}')).toBeInTheDocument();
  });

  it("TotalMessagesCard count=0 不除以零", () => {
    render(<TotalMessagesCard count={0} chatCount={0} />);
    expect(screen.getByText("0")).toBeInTheDocument();
    expect(screen.getByText('chatRatio:{"percent":0}')).toBeInTheDocument();
  });

  it("StreakCard 目前連續 >0 顯示火焰，=0 不顯示", () => {
    const { rerender } = render(<StreakCard current={5} longest={12} />);
    expect(screen.getByText("5")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.getByText("🔥")).toBeInTheDocument();

    rerender(<StreakCard current={0} longest={12} />);
    expect(screen.queryByText("🔥")).not.toBeInTheDocument();
  });

  // 卡片預設高一列，最長天數另起一行大字就會被下一列卡片蓋住；
  // 實際遮擋由 e2e/viewer-footprint.spec.ts 驗證，這裡擋排版退回兩段式
  it("StreakCard 最長天數與標籤同一行，目前天數不留額外行高", () => {
    render(<StreakCard current={5} longest={12} />);
    const longestRow = screen.getByText("12").parentElement;
    expect(longestRow).toHaveTextContent("longestStreak12daysUnit");
    expect(longestRow).toHaveClass("text-xs");
    expect(screen.getByText("5")).toHaveClass("leading-none");
  });

  it("MostActiveMonthCard month=null 顯示破折號", () => {
    const { rerender } = render(<MostActiveMonthCard month="2026-05" count={21} />);
    expect(screen.getByText("2026-05")).toBeInTheDocument();
    expect(screen.getByText('activeDays:{"count":21}')).toBeInTheDocument();

    rerender(<MostActiveMonthCard month={null} count={0} />);
    expect(screen.getByText("-")).toBeInTheDocument();
  });

  it("BadgesCard 空陣列只 render 標題，有徽章逐一 render", () => {
    const { rerender } = render(<BadgesCard badges={[]} />);
    expect(screen.getByText("badges")).toBeInTheDocument();

    rerender(
      <BadgesCard
        badges={[
          {
            id: "loyal-viewer",
            name: "忠實觀眾",
            category: "watch-time",
            unlockedAt: "2026-01-01T00:00:00.000Z",
            progress: 100,
          },
        ]}
      />
    );
    const name = screen.getByText("badgeItems.loyal-viewer.name");
    expect(name).toBeInTheDocument();

    // 桌機只加寬欄距：列距會乘上四排，放大前須核對最後一排名稱仍在
    // 卡片內（實際位置由 e2e/viewer-footprint.spec.ts 驗證）
    const grid = name.closest(".grid");
    expect(grid).toHaveClass("grid-cols-4", "gap-2", "lg:gap-x-3");
    expect(grid).not.toHaveClass("lg:gap-3");
  });

  it("RankingCard 進度條寬度等於百分位", () => {
    const { container } = render(<RankingCard watchPercentile={82.5} msgPercentile={40} />);
    const bars = container.querySelectorAll<HTMLElement>("[style]");
    const widths = Array.from(bars).map((bar) => bar.style.width);
    expect(widths).toContain("82.5%");
    expect(widths).toContain("40%");
    expect(screen.getByText('topPercent:{"percent":"17.5"}')).toBeInTheDocument();
    expect(screen.getByText('topPercent:{"percent":"60.0"}')).toBeInTheDocument();
  });

  // 100 是唯一第一名；99.97 是大頻道的第二名，相減四捨五入後同樣會變成
  // 0.0，須套下限。觀看與互動兩列各自換算，對調再驗一次
  const floorText = 'topPercent:{"percent":"0.1"}';
  it.each([
    { watch: 100, message: 99.97, watchText: "topRank", messageText: floorText },
    { watch: 99.97, message: 100, watchText: floorText, messageText: "topRank" },
  ])("RankingCard 不寫成前 0.0%（觀看 $watch、互動 $message）", (row) => {
    render(<RankingCard watchPercentile={row.watch} msgPercentile={row.message} />);
    expect(screen.getByText("watchRank").parentElement).toHaveTextContent(row.watchText);
    expect(screen.getByText("interactionRank").parentElement).toHaveTextContent(row.messageText);
  });

  // 同分並列第一時百分位低於 100，不可宣稱第 1 名
  it("RankingCard 百分位未滿 100 不寫第 1 名", () => {
    render(<RankingCard watchPercentile={66.7} msgPercentile={0} />);
    expect(screen.queryByText("topRank")).not.toBeInTheDocument();
    expect(screen.getByText('topPercent:{"percent":"33.3"}')).toBeInTheDocument();
    expect(screen.getByText('topPercent:{"percent":"100.0"}')).toBeInTheDocument();
  });

  it("RadarChartCard 送入尺寸後真 recharts render（非載入中佔位）", async () => {
    let observerCallback: ResizeObserverCallback | null = null;
    const originalResizeObserver = global.ResizeObserver;
    global.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        observerCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const { container } = render(
        <RadarChartCard
          scores={{
            watchTime: 80,
            interaction: 60,
            loyalty: 70,
            activity: 50,
            contribution: 40,
            community: 30,
          }}
        />
      );
      expect(screen.getByText("loadingChart")).toBeInTheDocument();
      await act(async () => {
        observerCallback?.(
          [{ contentRect: { width: 400, height: 300 } } as ResizeObserverEntry],
          {} as ResizeObserver
        );
        // SafeResponsiveContainer 以 requestAnimationFrame 批次寫入尺寸
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      expect(screen.queryByText("loadingChart")).not.toBeInTheDocument();
      expect(container.querySelector("svg")).not.toBeNull();
      expect(screen.getByText("engagementAnalysis")).toBeInTheDocument();
    } finally {
      global.ResizeObserver = originalResizeObserver;
    }
  });

  it("TrackingDaysCard 顯示天數，startDate=null 不炸", () => {
    const { rerender } = render(<TrackingDaysCard days={180} startDate="2026-01-01T00:00:00Z" />);
    expect(screen.getByText("180")).toBeInTheDocument();

    rerender(<TrackingDaysCard days={0} startDate={null} />);
    expect(screen.getByText("0")).toBeInTheDocument();
  });
});
