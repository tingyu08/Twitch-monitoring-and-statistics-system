"use client";

import dynamic from "next/dynamic";

import { MessageStatsSummary } from "@/features/viewer-dashboard/components/MessageStatsSummary";
import type { TimeRange } from "@/features/viewer-dashboard/components/TimeRangeSelector";
import type { GameStats, ViewerMessageStatsResponse } from "@/lib/api/viewer";

// 圖表元件含 recharts，改 dynamic 懶載入，避免進頁面首載 chunk
// （第 6 輪審查 AAE 自 [channelId]/page.tsx 隨區塊搬移，寫法不變）。
const MessageTrendChart = dynamic(
  () =>
    import("@/features/viewer-dashboard/components/MessageTrendChart").then(
      (mod) => mod.MessageTrendChart
    ),
  { ssr: false }
);
const InteractionBreakdownChart = dynamic(
  () =>
    import("@/features/viewer-dashboard/components/InteractionBreakdownChart").then(
      (mod) => mod.InteractionBreakdownChart
    ),
  { ssr: false }
);
const GameStatsChart = dynamic(
  () =>
    import("@/features/streamer-dashboard/charts/GameStatsChart").then((mod) => mod.GameStatsChart),
  { ssr: false }
);
const WatchTimeTrendChart = dynamic(
  () =>
    import("@/features/viewer-dashboard/components/WatchTimeTrendChart").then(
      (mod) => mod.WatchTimeTrendChart
    ),
  { ssr: false }
);

// 第 6 輪審查 AAE：自 [channelId]/page.tsx 抽出，JSX 與文案不變。
export function ChannelChatSection({
  t,
  messageStats,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  messageStats: ViewerMessageStatsResponse | null;
}) {
  if (!messageStats) return null;
  return (
    <div className="mb-8 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <h2 className="text-lg font-semibold theme-text-gradient mb-4">{t("stats.chatAnalysis")}</h2>

      <MessageStatsSummary summary={messageStats.summary} />

      <div className="grid gap-6 md:grid-cols-3 mt-6">
        <div className="md:col-span-2">
          <MessageTrendChart data={messageStats.dailyBreakdown} />
        </div>

        <div>
          <InteractionBreakdownChart data={messageStats.interactionBreakdown} />
        </div>
      </div>
    </div>
  );
}

export function ChannelWatchTrend({
  t,
  chartData,
  timeRange,
  displayDays,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  chartData: { date: string; watchHours: number; messageCount: number; emoteCount: number }[];
  timeRange: TimeRange;
  displayDays: number;
}) {
  return (
    <div className="theme-card p-6 mb-8">
      <h2 className="text-lg font-semibold mb-6 theme-text-gradient">
        {t("stats.watchTrend")}

        {timeRange === "all"
          ? `（${t("stats.allData")}）`
          : `（${t("stats.pastDays", { days: displayDays })}）`}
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
  if (!gameStats || gameStats.length === 0) return null;
  return (
    <div className="mb-8">
      <h2 className="text-lg font-semibold theme-text-gradient mb-4">
        {t("streamer.charts.gameSelection")}
      </h2>

      <GameStatsChart data={gameStats} loading={loading} />
    </div>
  );
}
