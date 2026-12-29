"use client";

import dynamic from "next/dynamic";

import { MessageStatsSummary } from "@/features/viewer-dashboard/components/MessageStatsSummary";
// 直接從 ChartStates 引入（不含 recharts），勿經 charts barrel
import { ChartLoading } from "@/features/streamer-dashboard/charts/ChartStates";
import { withChartBoundary } from "@/features/streamer-dashboard/charts/ChartChunkBoundary";
import type {
  CustomDateRange,
  TimeRange,
} from "@/features/viewer-dashboard/components/TimeRangeSelector";
import type { GameStats, ViewerMessageStatsResponse } from "@/lib/api/viewer";

// 圖表元件含 recharts，改 dynamic 懶載入，避免進頁面首載 chunk。
// loading fallback 高度對齊圖表首次 render（算式見各處）避免
// CLS；不帶 role=status/aria-busy（同頁多圖重複播報、fallback 直接
// 被移除語意不成立），可見載入文字已足夠。
// withChartBoundary 包局部 error boundary（chunk 失敗只掛該圖），
// 錯誤卡高度/外觀與 loading fallback 一致（下同）。Message/Interaction
// 無資料空狀態已改同高 466（見兩元件），三方高度一致不跳。
const MessageTrendChart = withChartBoundary(
  dynamic(
    () =>
      import("@/features/viewer-dashboard/components/MessageTrendChart").then(
        (mod) => mod.MessageTrendChart
      ),
    // 卡片：標題區 p-6（24+標題 16+space 6+desc 20+pb 24=90）+
    // 圖區 p-6 pt-0（圖 350+pb 24=374）+ 邊框 2 = 466
    {
      ssr: false,
      loading: () => (
        <ChartLoading className="h-[466px] rounded-xl border border-border bg-card text-card-foreground shadow" />
      ),
    }
  ),
  "message-trend",
  "h-[466px] rounded-xl border border-border bg-card text-card-foreground shadow",
  ["data"]
);
const InteractionBreakdownChart = withChartBoundary(
  dynamic(
    () =>
      import("@/features/viewer-dashboard/components/InteractionBreakdownChart").then(
        (mod) => mod.InteractionBreakdownChart
      ),
    // 同 MessageTrendChart 卡片結構 = 466
    {
      ssr: false,
      loading: () => (
        <ChartLoading className="h-[466px] rounded-xl border border-border bg-card text-card-foreground shadow" />
      ),
    }
  ),
  "interaction-breakdown",
  "h-[466px] rounded-xl border border-border bg-card text-card-foreground shadow",
  ["data"]
);
const GameStatsChart = withChartBoundary(
  dynamic(
    () =>
      import("@/features/streamer-dashboard/charts/GameStatsChart").then(
        (mod) => mod.GameStatsChart
      ),
    // 此處有傳 data、直接到最終卡片高：theme-card p-6+標題 mb-6+圖 250
    // +邊框 2 = 352
    { ssr: false, loading: () => <ChartLoading className="theme-card h-[352px]" /> }
  ),
  "channel-game-stats",
  "theme-card h-[352px]",
  ["data"]
);
const WatchTimeTrendChart = withChartBoundary(
  dynamic(
    () =>
      import("@/features/viewer-dashboard/components/WatchTimeTrendChart").then(
        (mod) => mod.WatchTimeTrendChart
      ),
    // 父容器與元件皆 h-80（320），本無 CLS；fallback 補載入視覺
    { ssr: false, loading: () => <ChartLoading className="h-80" /> }
  ),
  "watch-time-trend",
  "h-80",
  ["data"]
);

// 自 [channelId]/page.tsx 抽出，JSX 與文案不變。
export function ChannelChatSection({
  t,
  messageStats,
  hiddenSections = [],
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  messageStats: ViewerMessageStatsResponse | null;
  hiddenSections?: readonly string[];
}) {
  // null 只代表子查詢失敗（成功必回物件），顯示提示
  // 不讓區塊直接消失。純文字不搶 alert 槽位（多卡同文案重複播報）。
  if (!messageStats) {
    return (
      <div className="mb-8">
        <h2 className="text-lg font-semibold theme-text-gradient mb-4">
          {t("stats.chatAnalysis")}
        </h2>
        <p className="theme-card p-6 text-sm theme-text-secondary">
          {t("stats.sectionUnavailable")}
        </p>
      </div>
    );
  }
  return (
    <div className="mb-8 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <h2 className="text-lg font-semibold theme-text-gradient mb-4">{t("stats.chatAnalysis")}</h2>

      <MessageStatsSummary
        summary={messageStats.summary}
        hideFrequency={hiddenSections.includes("interactionFrequency")}
      />

      <div className="grid gap-6 md:grid-cols-3 mt-6">
        {!hiddenSections.includes("interactionFrequency") && (
          <div className="md:col-span-2">
            <MessageTrendChart data={messageStats.dailyBreakdown} />
          </div>
        )}

        {!hiddenSections.includes("interactions") && (
          <div>
            <InteractionBreakdownChart data={messageStats.interactionBreakdown} />
          </div>
        )}
      </div>
    </div>
  );
}

export function ChannelWatchTrend({
  t,
  chartData,
  timeRange,
  customRange,
  displayDays,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  chartData: { date: string; watchHours: number; messageCount: number; emoteCount: number }[];
  timeRange: TimeRange;
  customRange: CustomDateRange | null;
  displayDays: number;
}) {
  // 標題須跟圖表實際範圍一致：自訂範圍不是「過去 N 天」；
  // 「全部」實際查的是過去 365 天（後端上限），照實寫天數。
  // custom 但 customRange 為 null 時查詢退回過去 30 天，
  // 維持 pastDays（與 ChannelTimeRangeBar 同一守衛）。
  const rangeLabel =
    timeRange === "custom" && customRange
      ? t("timeRange.customRange", { days: displayDays })
      : t("stats.pastDays", { days: displayDays });
  return (
    <div className="theme-card p-6 mb-8">
      <h2 className="text-lg font-semibold mb-6 theme-text-gradient">
        {t("stats.watchTrend")}

        {`（${rangeLabel}）`}
      </h2>

      <div className="h-80">
        <WatchTimeTrendChart data={chartData} />
      </div>
    </div>
  );
}

export function ChannelGameSection({
  t,
  gameStats,
  loading,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  gameStats: GameStats[] | null;
  loading: boolean;
}) {
  // null=查詢失敗顯示提示；[]=無資料維持隱藏。
  if (!gameStats) {
    return (
      <div className="mb-8">
        <h2 className="text-lg font-semibold theme-text-gradient mb-4">
          {t("streamer.charts.gameSelection")}
        </h2>
        <p className="theme-card p-6 text-sm theme-text-secondary">
          {t("stats.sectionUnavailable")}
        </p>
      </div>
    );
  }
  if (gameStats.length === 0) return null;
  return (
    <div className="mb-8">
      <h2 className="text-lg font-semibold theme-text-gradient mb-4">
        {t("streamer.charts.gameSelection")}
      </h2>

      <GameStatsChart data={gameStats} loading={loading} />
    </div>
  );
}
