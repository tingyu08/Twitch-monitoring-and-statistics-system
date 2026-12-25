"use client";

import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";

// 第 6 輪審查 BL/AAL：直接從 ChartStates 引入，勿重建 charts barrel——
// barrel 會把所有圖表元件（含 recharts）拉進頁面 chunk，抵銷 dynamic import 拆分。
import {
  ChartLoading,
  ChartError,
  ChartEmpty,
  ChartDataLimitedBanner,
} from "@/features/streamer-dashboard/charts/ChartStates";
import type {
  useHeatmapData,
  useSubscriptionTrendData,
  useTimeSeriesData,
  ChartGranularity,
  ChartRange,
} from "@/features/streamer-dashboard/hooks/useChartData";

const TimeSeriesChart = dynamic(
  () =>
    import("@/features/streamer-dashboard/charts/TimeSeriesChart").then(
      (mod) => mod.TimeSeriesChart
    ),
  { ssr: false }
);

const HeatmapChart = dynamic(
  () => import("@/features/streamer-dashboard/charts/HeatmapChart").then((mod) => mod.HeatmapChart),
  { ssr: false }
);

const SubscriptionTrendChart = dynamic(
  () =>
    import("@/features/streamer-dashboard/charts/SubscriptionTrendChart").then(
      (mod) => mod.SubscriptionTrendChart
    ),
  { ssr: false }
);

// AAG：自頁面函式抽出（行數上限）；aria-label 沿用圖表標題 key，
// 粒度專屬文案待產品補 key 後再換。
function GranularitySelect({
  granularity,
  onChange,
}: {
  granularity: ChartGranularity;
  onChange: (value: ChartGranularity) => void;
}) {
  const t = useTranslations("streamer");
  return (
    <div className="flex flex-wrap gap-2">
      <select
        id="chart-granularity"
        name="chart-granularity"
        aria-label={t("scheduleAnalysis")}
        value={granularity}
        onChange={(e) => onChange(e.target.value as ChartGranularity)}
        className="px-3 py-1.5 bg-white/50 dark:bg-white/10 border border-purple-200 dark:border-white/10 rounded-lg text-sm theme-text-primary"
        data-testid="chart-granularity-select"
      >
        <option value="day">{t("byDay")}</option>
        <option value="week">{t("byWeek")}</option>
      </select>
    </div>
  );
}

// 第 6 輪審查 AAL：以下三個 section 自 streamer/page.tsx 抽出，JSX 與文案不變；
// 是否顯示（uiPrefs.showX）仍由頁面決定。
export function StreamerTimeSeriesSection({
  t,
  chartRange,
  granularity,
  onGranularityChange,
  bootstrapLoaded,
  timeSeries,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  chartRange: ChartRange;
  granularity: ChartGranularity;
  onGranularityChange: (value: ChartGranularity) => void;
  bootstrapLoaded: boolean;
  timeSeries: ReturnType<typeof useTimeSeriesData>;
}) {
  return (
    <div className="mb-8" data-testid="timeseries-section">
      <div className="theme-card p-4 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
          <h2
            className="text-lg sm:text-xl font-semibold theme-text-gradient"
            data-testid="timeseries-title"
          >
            {t("scheduleAnalysis")}
          </h2>
          <GranularitySelect granularity={granularity} onChange={onGranularityChange} />
        </div>

        {timeSeries.isLoading || (!bootstrapLoaded && timeSeries.data.length === 0) ? (
          <ChartLoading message={t("loadingCharts")} />
        ) : timeSeries.error ? (
          <ChartError error={timeSeries.error} onRetry={timeSeries.refresh} />
        ) : timeSeries.data.length === 0 ? (
          <ChartEmpty
            emoji="📊"
            title={t("noStreamData")}
            description={t("noStreamDataDesc", {
              range: chartRange,
            })}
            hint={t("tryOtherRange")}
          />
        ) : (
          <div data-testid="timeseries-chart">
            <TimeSeriesChart data={timeSeries.data} granularity={granularity} />
          </div>
        )}
      </div>
    </div>
  );
}

export function StreamerHeatmapSection({
  t,
  chartRange,
  bootstrapLoaded,
  heatmap,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  chartRange: ChartRange;
  bootstrapLoaded: boolean;
  heatmap: ReturnType<typeof useHeatmapData>;
}) {
  return (
    <div className="mb-8" data-testid="heatmap-section">
      <div className="theme-card p-4 sm:p-6">
        <h2
          className="text-lg sm:text-xl font-semibold theme-text-gradient mb-6"
          data-testid="heatmap-title"
        >
          {t("timeDistribution")}
        </h2>
        {heatmap.isLoading || (!bootstrapLoaded && heatmap.data.length === 0) ? (
          <ChartLoading message={t("loadingCharts")} />
        ) : heatmap.error ? (
          <ChartError error={heatmap.error} onRetry={heatmap.refresh} />
        ) : heatmap.data.length === 0 ? (
          <ChartEmpty
            emoji="🔥"
            title={t("noTimeData")}
            description={t("noStreamDataDesc", {
              range: chartRange,
            })}
            hint={t("tryOtherRange")}
          />
        ) : (
          <div data-testid="heatmap-chart">
            <HeatmapChart data={heatmap.data} maxValue={heatmap.maxValue} range={chartRange} />
          </div>
        )}
      </div>
    </div>
  );
}

export function StreamerSubscriptionSection({
  t,
  chartRange,
  bootstrapLoaded,
  subscriptionTrend,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  chartRange: ChartRange;
  bootstrapLoaded: boolean;
  subscriptionTrend: ReturnType<typeof useSubscriptionTrendData>;
}) {
  return (
    <div className="mb-8" data-testid="subscription-section">
      <div className="theme-card p-4 sm:p-6">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
          <h2 className="text-lg sm:text-xl font-semibold theme-text-gradient">{t("subTrends")}</h2>
        </div>

        {subscriptionTrend.currentDataDays < subscriptionTrend.minDataDays &&
          subscriptionTrend.currentDataDays > 0 && (
            <ChartDataLimitedBanner
              currentDays={subscriptionTrend.currentDataDays}
              minDays={subscriptionTrend.minDataDays}
            />
          )}

        {subscriptionTrend.isLoading ||
        (!bootstrapLoaded && subscriptionTrend.data.length === 0) ? (
          <ChartLoading message={t("loadingCharts")} />
        ) : subscriptionTrend.error ? (
          <ChartError error={subscriptionTrend.error} onRetry={subscriptionTrend.refresh} />
        ) : subscriptionTrend.data.length === 0 ? (
          <ChartEmpty
            emoji="📈"
            title={t("noSubData")}
            description={t("noSubDataDesc")}
            hint={t("subDataHint")}
          />
        ) : (
          <SubscriptionTrendChart
            data={subscriptionTrend.data}
            isEstimated={subscriptionTrend.isEstimated}
            currentDataDays={subscriptionTrend.currentDataDays}
            range={chartRange}
          />
        )}
      </div>
    </div>
  );
}
