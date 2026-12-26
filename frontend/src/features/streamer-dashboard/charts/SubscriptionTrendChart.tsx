"use client";

import React, { useMemo, useState, useCallback, useId } from "react";
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend } from "recharts";
import type { SubscriptionDataPoint } from "@/lib/api/streamer";
import type { ChartRange } from "../hooks/useChartData";
import { SafeResponsiveContainer } from "@/components/charts/SafeResponsiveContainer";
import { useTranslations } from "next-intl";

interface SubscriptionTrendChartProps {
  data: SubscriptionDataPoint[];
  isEstimated?: boolean;
  range?: ChartRange;
  currentDataDays?: number;
}

export function SubscriptionTrendChart({
  data,
  isEstimated = false,
  range,
  currentDataDays = 0,
}: SubscriptionTrendChartProps) {
  const t = useTranslations("streamer.charts.subs");
  // ABP：圖例鍵盤入口 group 以區塊標題命名（比照 AAS 圓餅），說明指向 tip。
  const tStreamer = useTranslations("streamer");
  const tipId = useId();
  const [visibleLines, setVisibleLines] = useState<Record<string, boolean>>({
    subsTotal: true,
    subsDelta: true,
  });

  // 將資料轉換為 Recharts 格式（只保留有資料的點）
  const chartData = useMemo(
    () =>
      data
        .filter((point) => point.subsTotal !== null) // 只顯示有資料的點
        .map((point) => ({
          date: point.date.split("-").slice(1).join("/"), // 轉換為 MM/DD 格式
          subsTotal: point.subsTotal,
          subsDelta: point.subsDelta,
        })),
    [data]
  );

  // 只在選擇 90d 且可用天數不足 90 天時顯示估算徽章
  const showEstimateBadge = range === "90d" && currentDataDays > 0 && currentDataDays < 90;

  // ABP：圖例點擊與鍵盤入口共用同一個 toggle，兩邊狀態永遠同步。
  const toggleLine = useCallback((key: string) => {
    setVisibleLines((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  // Recharts Legend onClick payload 結構: { value, id, type, color, payload, dataKey }
  const handleLegendClick = useCallback(
    (e: { dataKey?: unknown }) => {
      const key = e?.dataKey;
      if (!key || typeof key !== "string") return;
      toggleLine(key);
    },
    [toggleLine]
  );

  return (
    <div className="w-full relative text-gray-600 dark:text-gray-300">
      {/* 估算徽章放在圖表外層，避免跑版 */}
      {showEstimateBadge && (
        <div className="mb-2 flex justify-start">
          {/* ACA：舊 bg-amber-900/40+text-amber-100 淺色近白卡上僅約 1.9:1；淺色改 amber-50/800（約 6.8:1），深色 token 不變 */}
          <span className="inline-flex items-center gap-1 px-2 py-1 bg-amber-50 dark:bg-amber-900/40 border border-amber-300 dark:border-amber-500/60 rounded text-xs text-amber-800 dark:text-amber-100">
            {/* ABU：⚠️ 為裝飾，旁邊文字已走 i18n 完整表達估算，aria-hidden
                避免 SR 重複唸（舊 aria-label="estimate" 寫死英文） */}
            <span aria-hidden="true">⚠️</span>
            <span>{t("estimate", { days: currentDataDays })}</span>
          </span>
        </div>
      )}
      <LegendKeyboardEntry
        groupLabel={tStreamer("subTrends")}
        tipId={tipId}
        lines={[
          { key: "subsTotal", label: t("total") },
          { key: "subsDelta", label: t("netChange") },
        ]}
        visibleLines={visibleLines}
        onToggle={toggleLine}
      />
      <SafeResponsiveContainer height={300}>
        <LineChart data={chartData} margin={{ top: 5, right: 30, left: 20, bottom: 5 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#374151" />
          <XAxis
            dataKey="date"
            stroke="currentColor"
            tick={{ fill: "currentColor", fontSize: 12 }}
          />
          <YAxis
            stroke="currentColor"
            tick={{ fill: "currentColor", fontSize: 12 }}
            label={{
              value: t("yAxis"),
              angle: -90,
              position: "insideLeft",
              fill: "currentColor",
            }}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: "#1F2937",
              border: "1px solid #374151",
              borderRadius: "0.375rem",
              color: "#F3F4F6",
            }}
            labelStyle={{ color: "#D1D5DB" }}
            itemStyle={{ color: "#F3F4F6" }}
            formatter={(value, name) => {
              // name maps to Line's name prop, which is translated
              const val = (value as number) ?? 0;
              if (name === t("netChange") && val > 0) {
                return [`+${val}`, name];
              }
              return [val, name];
            }}
          />
          <Legend
            wrapperStyle={{ paddingTop: "12px" }}
            iconType="line"
            onClick={handleLegendClick}
            formatter={(value: string, entry: { payload?: { dataKey?: string } }) => {
              // value matches Line name
              const dataKey = entry?.payload?.dataKey;
              const isHidden = dataKey ? !visibleLines[dataKey] : false;
              return (
                <span
                  className="text-gray-600 dark:text-gray-300"
                  style={{
                    cursor: "pointer",
                    opacity: isHidden ? 0.4 : 1,
                    textDecoration: isHidden ? "line-through" : "none",
                  }}
                >
                  {value}
                </span>
              );
            }}
          />
          <Line
            type="monotone"
            dataKey="subsTotal"
            name={t("total")}
            stroke="#A78BFA"
            strokeWidth={2}
            dot={{ r: 4, fill: "#A78BFA" }}
            activeDot={{ r: 6 }}
            animationDuration={1500}
            hide={!visibleLines["subsTotal"]}
          />
          <Line
            type="monotone"
            dataKey="subsDelta"
            name={t("netChange")}
            stroke="#60A5FA"
            strokeWidth={2}
            dot={{ r: 3, fill: "#60A5FA" }}
            activeDot={{ r: 5 }}
            animationDuration={1500}
            strokeDasharray="5 5"
            hide={!visibleLines["subsDelta"]}
          />
        </LineChart>
      </SafeResponsiveContainer>
      <div className="mt-4 text-xs text-gray-600 dark:text-gray-300 text-center">
        <p>
          💡 <span id={tipId}>{t("tip")}</span>
        </p>
      </div>
    </div>
  );
}

// ABP：圖例切換原為滑鼠專用，比照 AAS 圓餅補 sr-only 鍵盤入口
// （focus-within 時顯示、視覺不變）；名稱只用線名，狀態由 aria-pressed
// 表達，說明以 describedby 指向既有 tip 文案。抽同檔子元件是因主函式
// 加上入口後超過 max-lines-per-function 150 上限。
function LegendKeyboardEntry({
  groupLabel,
  tipId,
  lines,
  visibleLines,
  onToggle,
}: {
  groupLabel: string;
  tipId: string;
  lines: { key: string; label: string }[];
  visibleLines: Record<string, boolean>;
  onToggle: (key: string) => void;
}) {
  return (
    <div
      role="group"
      aria-label={groupLabel}
      aria-describedby={tipId}
      className="sr-only focus-within:not-sr-only focus-within:absolute focus-within:z-10 focus-within:flex focus-within:gap-2"
    >
      {lines.map(({ key, label }) => (
        <button
          key={key}
          type="button"
          aria-pressed={visibleLines[key]}
          onClick={() => onToggle(key)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
