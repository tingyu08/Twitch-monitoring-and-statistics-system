"use client";

import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";

// 直接從 ChartStates 引入，勿重建 charts barrel——
// barrel 會把所有圖表元件（含 recharts）拉進頁面 chunk，抵銷 dynamic import 拆分。
import {
  ChartLoading,
  ChartError,
  ChartEmpty,
  ChartDataLimitedBanner,
} from "@/features/streamer-dashboard/charts/ChartStates";
import { withChartBoundary } from "@/features/streamer-dashboard/charts/ChartChunkBoundary";
import type {
  useHeatmapData,
  useSubscriptionTrendData,
  useTimeSeriesData,
  ChartGranularity,
  ChartRange,
} from "@/features/streamer-dashboard/hooks/useChartData";

// dynamic 圖表補 loading fallback，高度對齊圖表首次 render
// （算式見各處），避免 chunk 到達前容器高度 0 的版面跳動（CLS）。
// 不帶 role=status/aria-busy：同頁多圖同時載入會重複播報同一句，
// 且 fallback 直接被移除、aria-busy 永遠不會轉 false，語意不成立；
// 可見載入文字已足夠（與資料載入中的 ChartLoading 同一外觀）。
// withChartBoundary 包局部 error boundary（chunk 失敗只掛該圖、
// 不整頁），錯誤卡高度與 loading fallback 一致（下同）。
const TimeSeriesChart = withChartBoundary(
  dynamic(
    () =>
      import("@/features/streamer-dashboard/charts/TimeSeriesChart").then(
        (mod) => mod.TimeSeriesChart
      ),
    // 圖高 300（SafeResponsiveContainer height=300，figure 無 padding）
    { ssr: false, loading: () => <ChartLoading /> }
  ),
  "timeseries",
  "h-[300px]",
  ["data"]
);

const HeatmapChart = withChartBoundary(
  dynamic(
    () =>
      import("@/features/streamer-dashboard/charts/HeatmapChart").then((mod) => mod.HeatmapChart),
    // 標題列 text-sm+mb-4≈36 + grid 8 列 h-8 gap-1（8*32+7*4=284）
    // + 表格切換鈕 mt-2+py-2+圖示 16（8+32=40）= 360
    // （窄螢幕橫向捲軸可能再加約 8，殘餘）
    { ssr: false, loading: () => <ChartLoading className="h-[360px]" /> }
  ),
  "heatmap",
  "h-[360px]",
  ["data"]
);

const SubscriptionTrendChart = withChartBoundary(
  dynamic(
    () =>
      import("@/features/streamer-dashboard/charts/SubscriptionTrendChart").then(
        (mod) => mod.SubscriptionTrendChart
      ),
    // 圖高 300 + mt-4 footer；tip 文字窄螢幕折 3 行（364）、中寬 2 行
    // （348）、寬螢幕 1 行（332）。估算徽章（+約 34）首載 30d 不出現，
    // 隱藏該區切 90d 再打開的罕見路徑仍會跳，列殘餘。
    {
      ssr: false,
      loading: () => <ChartLoading className="h-[364px] sm:h-[348px] lg:h-[332px]" />,
    }
  ),
  "subscription-trend",
  "h-[364px] sm:h-[348px] lg:h-[332px]",
  ["data"]
);

// 自頁面函式抽出（行數上限）；aria-label 沿用圖表標題 key，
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

// 以下三個 section 自 streamer/page.tsx 抽出，JSX 與文案不變；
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
          // 與 dynamic fallback 同高（360），資料到達不跳
          <ChartLoading message={t("loadingCharts")} className="h-[360px]" />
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
            <HeatmapChart data={heatmap.data} range={chartRange} />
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
          // 與 dynamic fallback 同高，資料到達不跳
          <ChartLoading
            message={t("loadingCharts")}
            className="h-[364px] sm:h-[348px] lg:h-[332px]"
          />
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
          // 徽章標的是圖上有幾天資料，必須用期間內天數；上方提示判斷
          // 資料是否足夠，才用累積天數
          <SubscriptionTrendChart
            data={subscriptionTrend.data}
            isEstimated={subscriptionTrend.isEstimated}
            currentDataDays={subscriptionTrend.availableDays}
            range={chartRange}
          />
        )}
      </div>
    </div>
  );
}
