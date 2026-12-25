"use client";

import { useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";

import { StreamSummaryCards } from "@/features/streamer-dashboard/components/StreamSummaryCards";
import { DisplayPreferences } from "@/features/streamer-dashboard/components/DisplayPreferences";
import {
  useTimeSeriesData,
  useHeatmapData,
  useSubscriptionTrendData,
  type ChartRange,
  type ChartGranularity,
} from "@/features/streamer-dashboard/hooks/useChartData";
import { useUiPreferences } from "@/features/streamer-dashboard/hooks/useUiPreferences";
import { DashboardHeader } from "@/components";
import { QuickActionsPanel } from "@/features/streamer-dashboard/components/QuickActionsPanel";
import { StreamSettingsEditor } from "@/features/streamer-dashboard/components/StreamSettingsEditor";

import { useStreamerAuthGate } from "./useStreamerAuthGate";
import { useStreamerBootstrap } from "./useStreamerBootstrap";
import { StreamerProfileHeader } from "./StreamerProfileHeader";
import { StreamerAccountCard } from "./StreamerAccountCard";
import {
  StreamerHeatmapSection,
  StreamerSubscriptionSection,
  StreamerTimeSeriesSection,
} from "./StreamerChartSections";

const GameStatsChart = dynamic(
  () =>
    import("@/features/streamer-dashboard/charts/GameStatsChart").then((mod) => mod.GameStatsChart),
  { ssr: false }
);

export default function StreamerDashboard() {
  const t = useTranslations("streamer");
  const { preferences, togglePreference, isLoaded, visibleCount } = useUiPreferences();
  const { user, loading, error, logout } = useStreamerAuthGate(t);
  const bootstrapLoaded = useStreamerBootstrap(user);

  const [chartRange, setChartRange] = useState<ChartRange>("30d");
  const [granularity, setGranularity] = useState<ChartGranularity>("day");

  // Epic 4 state
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);

  const canFetch = !!user && bootstrapLoaded;

  const timeSeries = useTimeSeriesData(chartRange, granularity, canFetch);
  const heatmap = useHeatmapData(chartRange, canFetch);
  const subscriptionTrend = useSubscriptionTrendData(chartRange, canFetch);

  const visibleSectionCount = useMemo(() => {
    if (typeof visibleCount === "number") return visibleCount;
    const prefs = preferences ?? {};
    return [
      "showSummaryCards",
      "showTimeSeriesChart",
      "showHeatmapChart",
      "showSubscriptionChart",
    ].reduce((acc, key) => (prefs[key as keyof typeof prefs] ? acc + 1 : acc), 0);
  }, [preferences, visibleCount]);

  const uiPrefs = useMemo(
    () =>
      preferences ?? {
        showSummaryCards: true,
        showTimeSeriesChart: true,
        showHeatmapChart: true,
        showSubscriptionChart: true,
      },
    [preferences]
  );

  if (loading) {
    return (
      // ZZ：補 main 地標（原 div，版面不變）
      <main className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-purple-400"></div>
      </main>
    );
  }

  if (error) {
    return (
      <main className="min-h-screen flex flex-col items-center justify-center p-4">
        <p className="text-red-400 mb-4 text-xl">{t("dashboardLoadFailed")}</p>
        <p className="text-purple-300 dark:text-purple-400/70 mb-4">{error}</p>
        <p className="text-purple-300/50 text-sm">{t("dashboardReturningHome")}</p>
      </main>
    );
  }

  if (!isLoaded) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-purple-400"></div>
      </main>
    );
  }

  return (
    <div className="min-h-screen" data-testid="dashboard-container" data-loaded="true">
      {/* Header Bar */}
      <DashboardHeader variant="streamer" />

      {/* ZZ：內容區改 main 地標；DashboardHeader 留在 main 外成 banner、modal 亦在外 */}
      <main className="max-w-7xl mx-auto px-4 py-4 sm:py-6 md:py-8">
        <StreamerProfileHeader t={t} user={user} onLogout={logout} />

        <div className="mb-6 flex justify-end">
          <DisplayPreferences preferences={uiPrefs} onToggle={togglePreference} compact />
        </div>

        {/* Story 1.2: 開台統計總覽 */}
        {uiPrefs.showSummaryCards && (
          <div className="mb-8" data-testid="summary-section">
            <StreamSummaryCards
              enabled={canFetch}
              selectedRange={chartRange}
              onRangeChange={setChartRange}
            />
          </div>
        )}

        {/* Story 1.3: 時間與頻率圖表 */}
        {uiPrefs.showTimeSeriesChart && (
          <StreamerTimeSeriesSection
            t={t}
            chartRange={chartRange}
            granularity={granularity}
            onGranularityChange={setGranularity}
            bootstrapLoaded={bootstrapLoaded}
            timeSeries={timeSeries}
          />
        )}

        {/* Story 1.3: 熱力圖 */}
        {uiPrefs.showHeatmapChart && (
          <StreamerHeatmapSection
            t={t}
            chartRange={chartRange}
            bootstrapLoaded={bootstrapLoaded}
            heatmap={heatmap}
          />
        )}

        {/* Story 1.4: 訂閱趨勢 */}
        {uiPrefs.showSubscriptionChart && (
          <StreamerSubscriptionSection
            t={t}
            chartRange={chartRange}
            bootstrapLoaded={bootstrapLoaded}
            subscriptionTrend={subscriptionTrend}
          />
        )}

        {/* Story 6.5: Category Performance */}
        <div className="mb-8">
          <GameStatsChart range={chartRange} />
        </div>

        {visibleSectionCount === 0 && (
          <div className="mb-8 p-6 rounded-2xl border border-dashed border-white/20 bg-white/5 text-center text-purple-300/70">
            {t("allHidden")}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <StreamerAccountCard t={t} user={user} />

          {/* Quick Actions Panel */}
          <div className="h-full">
            <QuickActionsPanel onManageSettings={() => setIsSettingsOpen(true)} />
          </div>
        </div>
      </main>

      {/* Stream Settings Editor */}
      <StreamSettingsEditor isOpen={isSettingsOpen} onClose={() => setIsSettingsOpen(false)} />
    </div>
  );
}
