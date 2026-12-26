"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { useStreamerSummary, type ChartRange } from "../hooks/useChartData";
import { StatCard } from "./StatCard";
import { DateRangePicker } from "./DateRangePicker";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";
import { claimPriorityAlertSlot } from "../charts/alertSlot";

type DateRange = ChartRange;

interface StreamSummaryCardsProps {
  /** bootstrap 未結束時為 false：不自抓 summary，避免與 BFF 重複請求（UH）。 */
  enabled?: boolean;
  selectedRange?: DateRange;
  onRangeChange?: (range: DateRange) => void;
}

export function StreamSummaryCards({
  enabled = true,
  selectedRange,
  onRangeChange,
}: StreamSummaryCardsProps) {
  const t = useTranslations("streamer");
  const [internalRange, setInternalRange] = useState<DateRange>("30d");
  const range = selectedRange ?? internalRange;
  const handleRangeChange = (nextRange: DateRange) => {
    if (onRangeChange) {
      onRangeChange(nextRange);
      return;
    }
    setInternalRange(nextRange);
  };
  const {
    data: summary,
    error: queryError,
    isPending,
    refetch,
  } = useStreamerSummary(range, enabled);
  // 第 6 輪審查 UQ：離線 paused 時 isLoading 為 false，改用
  // enabled && isPending 顯示骨架而非誤報無資料；bootstrap 前
  // （尚無預填資料）自行顯示骨架，預填到達後直接顯示。
  const loading = (enabled && isPending) || (!enabled && !summary);
  // 背景重抓失敗但已有快取 summary 時保留畫面，不被錯誤蓋掉（UQ）。
  const apiErrorMessage = useApiErrorMessage();
  // VV（ERR-4）：原直接顯示英文 message，改依 code/status 在地化
  const error = queryError && !summary ? apiErrorMessage(queryError) : null;

  const getDays = (r: DateRange) => (r === "7d" ? "7" : r === "30d" ? "30" : "90");

  if (error) {
    // 錯誤時保留範圍選擇器，讓使用者能切換範圍恢復。
    return (
      <section className="space-y-6" aria-label={t("overviewTitle")}>
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <h2 id="stats-heading" className="text-2xl theme-text-gradient">
            {t("overviewTitle")}
          </h2>
          <DateRangePicker selectedRange={range} onRangeChange={handleRangeChange} />
        </div>
        {/* ACJ：納入 alert 槽位（優先 claim，見 alertSlot），不再
            硬編 role/aria-live 與圖表錯誤卡同波雙播；key 讓錯誤區
            與 StatCards grid 不沿用同一 DOM 節點、role 不殘留。 */}
        <div
          key="summary-error"
          ref={claimPriorityAlertSlot}
          className="bg-red-50 dark:bg-red-900/20 border border-red-300 dark:border-red-700 rounded-lg p-6"
        >
          <p className="text-red-800 dark:text-red-400">⚠️ {error}</p>
          <button
            type="button"
            onClick={() => void refetch()}
            className="mt-4 px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-sm transition-colors"
          >
            {t("charts.states.retry")}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="space-y-6" aria-label={t("overviewTitle")}>
      {/* 時間範圍選擇器 */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <h2 id="stats-heading" className="text-2xl theme-text-gradient">
          {t("overviewTitle")}
        </h2>
        <DateRangePicker selectedRange={range} onRangeChange={handleRangeChange} />
      </div>

      {/* Summary Cards */}
      {loading ? (
        <div
          className="grid grid-cols-1 md:grid-cols-3 gap-6"
          role="status"
          aria-busy="true"
          aria-label={t("loadingCharts")}
        >
          {[1, 2, 3].map((i) => (
            <div key={i} className="theme-card p-6 animate-pulse" aria-hidden="true">
              <div className="h-4 bg-gray-700 rounded w-24 mb-4"></div>
              <div className="h-10 bg-gray-700 rounded w-32 mb-2"></div>
              <div className="h-3 bg-gray-700 rounded w-16"></div>
            </div>
          ))}
          <span className="sr-only">{t("loadingCharts")}</span>
        </div>
      ) : summary ? (
        // 檢查是否所有值都是 0（無資料狀態）
        summary.totalStreamSessions === 0 &&
        summary.totalStreamHours === 0 &&
        summary.avgStreamDurationMinutes === 0 ? (
          <div className="theme-card p-12 text-center">
            <p className="theme-text-secondary text-lg">{t("noStreamData")}</p>
            <p className="theme-text-muted text-sm mt-2">{t("startStreamHint")}</p>
            {summary.isEstimated && (
              <p className="text-yellow-800 dark:text-yellow-500 text-xs mt-4 px-3 py-1 bg-yellow-50 dark:bg-yellow-900/20 border border-yellow-300 dark:border-yellow-700 rounded inline-block">
                ⚠️ {t("summary.dataSyncing")}
              </p>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <StatCard
              title={t("summary.totalHours")}
              value={summary.totalStreamHours}
              unit={t("summary.unitHours")}
              subtitle={t("summary.pastDays", { days: getDays(range) })}
              isEstimated={summary.isEstimated}
            />
            <StatCard
              title={t("summary.totalSessions")}
              value={summary.totalStreamSessions}
              unit={t("summary.unitSessions")}
              subtitle={t("summary.pastDays", { days: getDays(range) })}
              isEstimated={summary.isEstimated}
            />
            <StatCard
              title={t("summary.avgDuration")}
              value={summary.avgStreamDurationMinutes}
              unit={t("summary.unitMinutes")}
              subtitle={t("summary.avgDesc")}
              isEstimated={summary.isEstimated}
            />
          </div>
        )
      ) : (
        <div className="theme-card p-12 text-center">
          <p className="theme-text-secondary text-lg">{t("noStreamData")}</p>
          <p className="theme-text-muted text-sm mt-2">{t("startStreamHint")}</p>
        </div>
      )}
    </section>
  );
}
