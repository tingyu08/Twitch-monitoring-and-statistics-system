"use client";

import { useRef, useState, useEffect } from "react";
import { useTranslations } from "next-intl";
import { getStreamerSummary, type StreamerSummary } from "@/lib/api/streamer";
import { StatCard } from "./StatCard";
import { DateRangePicker } from "./DateRangePicker";
import { apiLogger } from "@/lib/logger";

type DateRange = "7d" | "30d" | "90d";

interface StreamSummaryCardsProps {
  initialSummary?: StreamerSummary | null;
  initialRange?: DateRange;
  selectedRange?: DateRange;
  onRangeChange?: (range: DateRange) => void;
}

export function StreamSummaryCards({
  initialSummary = null,
  initialRange = "30d",
  selectedRange,
  onRangeChange,
}: StreamSummaryCardsProps) {
  const t = useTranslations("streamer");
  const [internalRange, setInternalRange] = useState<DateRange>(initialRange);
  const range = selectedRange ?? internalRange;
  const handleRangeChange = (nextRange: DateRange) => {
    if (onRangeChange) {
      onRangeChange(nextRange);
      return;
    }
    setInternalRange(nextRange);
  };
  const [summary, setSummary] = useState<StreamerSummary | null>(initialSummary);
  const [loading, setLoading] = useState(!initialSummary);
  const appliedInitialRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const fetchSummary = async () => {
      if (initialSummary && range === initialRange && appliedInitialRef.current !== initialRange) {
        appliedInitialRef.current = initialRange;
        setSummary(initialSummary);
        setError(null); // SF：bootstrap 資料到達清掉先前自抓的錯誤
        setLoading(false);
        return;
      }
      try {
        setLoading(true);
        setError(null);
        const data = await getStreamerSummary(range);
        // 第 6 輪審查 BH：快速切換範圍時舊回應不得覆蓋新範圍。
        if (!cancelled) setSummary(data);
      } catch (err) {
        if (cancelled) return;
        apiLogger.error("Failed to fetch summary:", err);
        setError(err instanceof Error ? err.message : "Failed to load stats");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchSummary();
    return () => {
      cancelled = true;
    };
  }, [range, initialSummary, initialRange]);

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
        <div
          className="bg-red-900/20 border border-red-700 rounded-lg p-6"
          role="alert"
          aria-live="assertive"
        >
          <p className="text-red-400">⚠️ {error}</p>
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
              <p className="text-yellow-500 text-xs mt-4 px-3 py-1 bg-yellow-900/20 border border-yellow-700 rounded inline-block">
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
