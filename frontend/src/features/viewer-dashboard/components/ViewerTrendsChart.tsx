"use client";

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { LineChart, Line, XAxis, YAxis, Tooltip, Legend } from "recharts";
import { SafeResponsiveContainer } from "@/components/charts/SafeResponsiveContainer";
import type { ViewerTrendPoint } from "@/lib/api/viewer";

/** 按天聚合後的資料點 */
export interface DailyViewerTrendPoint {
  /** YYYY-MM-DD */
  date: string;
  avgViewers: number;
  peakViewers: number;
  /** 當天所有直播 session（供點擊展開使用） */
  sessions: ViewerTrendPoint[];
}

/**
 * 將每場直播的資料點按天聚合：
 * - avgViewers = 各場加權平均（依 durationHours 加權）
 * - peakViewers = 當天最高值
 */
function aggregateByDay(data: ViewerTrendPoint[]): DailyViewerTrendPoint[] {
  const dayMap = new Map<string, ViewerTrendPoint[]>();

  for (const point of data) {
    // 以本地日期分組。ISO 字串前 10 碼是 UTC 日期，
    // UTC+8 凌晨開的台會被歸到前一天，與畫面顯示的本地時間不一致。
    const local = new Date(point.date);
    const pad = (n: number) => String(n).padStart(2, "0");
    const dayKey = Number.isNaN(local.getTime())
      ? point.date.slice(0, 10)
      : `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}`;
    const existing = dayMap.get(dayKey);
    if (existing) {
      existing.push(point);
    } else {
      dayMap.set(dayKey, [point]);
    }
  }

  const result: DailyViewerTrendPoint[] = [];

  for (const [dayKey, sessions] of dayMap) {
    let totalWeightedViewers = 0;
    let totalDuration = 0;
    let peakViewers = 0;

    for (const session of sessions) {
      const duration = session.durationHours || 0;
      totalWeightedViewers += session.avgViewers * duration;
      totalDuration += duration;
      peakViewers = Math.max(peakViewers, session.peakViewers);
    }

    result.push({
      date: dayKey,
      avgViewers: totalDuration > 0 ? Math.round(totalWeightedViewers / totalDuration) : 0,
      peakViewers,
      sessions,
    });
  }

  return result.sort((a, b) => a.date.localeCompare(b.date));
}

// 圖表點擊無鍵盤入口，補 select（選日）+ 按鈕（開啟）
// 兩個 tab stop（每天一顆按鈕在 365 天範圍會爆 tab stops）。sr-only
// 不改視覺，focus-within 時顯示讓鍵盤焦點可見；文案沿用既有 key。
// 不在 onChange 直接開啟（部分平台方向鍵即觸發 change）。
function DayKeyboardEntry({
  dailyData,
  onSelect,
  selectLabel,
  openLabel,
}: {
  dailyData: DailyViewerTrendPoint[];
  onSelect: (point: DailyViewerTrendPoint) => void;
  selectLabel: string;
  openLabel: string;
}) {
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const selected =
    dailyData.find((point) => point.date === selectedDate) ?? dailyData[dailyData.length - 1];
  if (!selected) return null;
  return (
    <div className="sr-only focus-within:not-sr-only focus-within:absolute focus-within:z-10 focus-within:flex focus-within:gap-2">
      <select
        aria-label={selectLabel}
        value={selected.date}
        onChange={(e) => setSelectedDate(e.target.value)}
      >
        {dailyData.map((point) => (
          <option key={point.date} value={point.date}>
            {point.date}
          </option>
        ))}
      </select>
      <button
        type="button"
        aria-label={`${selected.date} ${openLabel}`}
        onClick={() => onSelect(selected)}
      >
        {openLabel}
      </button>
    </div>
  );
}

interface Props {
  data: ViewerTrendPoint[];
  loading?: boolean;
  /** 點擊某天的資料點，回傳該天所有直播 session */
  onDayClick?: (sessions: ViewerTrendPoint[], date: string) => void;
  /** @deprecated 請改用 onDayClick */
  onPointClick?: (point: ViewerTrendPoint) => void;
}

export function ViewerTrendsChart({ data, loading, onDayClick, onPointClick }: Props) {
  const t = useTranslations();

  const dailyData = useMemo(() => aggregateByDay(data || []), [data]);

  const handleDaySelect = (point: DailyViewerTrendPoint) => {
    if (onDayClick) {
      onDayClick(point.sessions, point.date);
    } else if (onPointClick) {
      const firstSession = point.sessions[0];
      if (firstSession) onPointClick(firstSession);
    }
  };

  const handleChartClick = (e: unknown) => {
    // recharts 3 無 activePayload，改用 activeTooltipIndex
    const rawIdx = (e as { activeTooltipIndex?: unknown } | null)?.activeTooltipIndex;
    if (rawIdx === null || rawIdx === undefined) return;
    const idx = Number(rawIdx);
    if (!Number.isInteger(idx) || !dailyData[idx]) return;
    handleDaySelect(dailyData[idx]);
  };

  const handleDotClick = (_e: unknown, payload: unknown) => {
    const point = (payload as { payload?: DailyViewerTrendPoint } | null)?.payload;
    if (point) {
      handleDaySelect(point);
    }
  };

  if (loading) {
    return (
      <div className="theme-card p-6">
        <div className="h-[300px] flex items-center justify-center">
          <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-purple-600"></div>
        </div>
      </div>
    );
  }

  if (!data || data.length === 0) {
    return (
      <div className="theme-card p-6">
        <h3 className="text-lg font-semibold theme-text-primary mb-4">
          {t("charts.viewerTrends")}
        </h3>
        <div className="h-[200px] flex items-center justify-center">
          <p className="theme-text-muted">{t("charts.noViewerData")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="theme-card p-6 relative">
      <h3 className="text-lg font-semibold theme-text-primary mb-4 flex items-center gap-2">
        {t("charts.viewerTrends")}
        <span className="text-xs font-normal theme-text-secondary bg-gray-100 dark:bg-white/10 px-2 py-0.5 rounded-full">
          {t("charts.clickForDetails")}
        </span>
      </h3>
      {(onDayClick || onPointClick) && (
        <DayKeyboardEntry
          dailyData={dailyData}
          onSelect={handleDaySelect}
          selectLabel={t("charts.viewerTrends")}
          openLabel={t("charts.clickForDetails")}
        />
      )}
      <div className="h-[300px] text-gray-600 dark:text-gray-300">
        <SafeResponsiveContainer width="100%" height="100%">
          <LineChart
            data={dailyData}
            margin={{ top: 5, right: 20, left: 10, bottom: 5 }}
            onClick={handleChartClick}
            className={onDayClick || onPointClick ? "cursor-pointer" : ""}
          >
            <XAxis
              dataKey="date"
              tick={{ fill: "currentColor", fontSize: 11 }}
              tickFormatter={(value: string) => value.slice(5)} // MM-DD
            />
            <YAxis tick={{ fill: "currentColor", fontSize: 11 }} width={40} />
            <Tooltip
              contentStyle={{
                backgroundColor: "#1f2937",
                borderColor: "#374151",
                color: "#fff",
                borderRadius: "8px",
              }}
              wrapperStyle={{ pointerEvents: "none" }}
              itemStyle={{ color: "#fff" }}
              formatter={(value, name) => [
                ((value as number) ?? 0).toLocaleString(),
                name === "avgViewers" ? t("charts.avgViewers") : t("charts.peakViewers"),
              ]}
              labelFormatter={(label, payload) => {
                if (payload && payload[0]) {
                  const point = payload[0].payload as DailyViewerTrendPoint;
                  const sessionCount = point.sessions.length;
                  if (sessionCount === 1) {
                    return `${label} - ${point.sessions[0]?.title ?? ""}`;
                  }
                  return `${label} (${t("charts.sessionCount", { count: sessionCount })})`;
                }
                return label;
              }}
            />
            <Legend
              formatter={(value) => (
                <span className="text-gray-600 dark:text-gray-300">
                  {value === "avgViewers" ? t("charts.avgViewers") : t("charts.peakViewers")}
                </span>
              )}
            />
            <Line
              type="monotone"
              dataKey="avgViewers"
              stroke="#8b5cf6"
              strokeWidth={2}
              dot={{ fill: "#8b5cf6", r: 4 }}
              activeDot={{
                r: 8,
                stroke: "#fff",
                strokeWidth: 2,
                cursor: "pointer",
                onClick: handleDotClick,
              }}
            />
            <Line
              type="monotone"
              dataKey="peakViewers"
              stroke="#f43f5e"
              strokeWidth={2}
              dot={{ fill: "#f43f5e", r: 4 }}
              activeDot={{
                r: 8,
                stroke: "#fff",
                strokeWidth: 2,
                cursor: "pointer",
                onClick: handleDotClick,
              }}
            />
          </LineChart>
        </SafeResponsiveContainer>
      </div>
      <p className="text-xs theme-text-muted mt-3 text-center">
        {t("charts.viewerTrendsDesc", { count: data.length })}
      </p>
    </div>
  );
}
