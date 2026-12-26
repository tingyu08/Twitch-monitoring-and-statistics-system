"use client";

import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend } from "recharts";
import type { TimeSeriesDataPoint } from "@/lib/api/streamer";
import { SafeResponsiveContainer } from "@/components/charts/SafeResponsiveContainer";
import { formatMonthDay } from "@/lib/utils/format-date";
import { useTranslations } from "next-intl";

interface TimeSeriesChartProps {
  data: TimeSeriesDataPoint[];
  granularity: "day" | "week";
}

export function TimeSeriesChart({ data, granularity }: TimeSeriesChartProps) {
  const t = useTranslations("streamer.charts.timeSeries");

  // 第 3 輪審查 L1：後端給的是 UTC 的 YYYY-MM-DD；以前用 new Date() 再取
  // 本地 getMonth()/getDate()，UTC 以西的時區會少一天。改用切字串。
  const formatDate = (dateStr: string) => {
    return formatMonthDay(dateStr);
  };

  const formatXAxis = (value: string) => {
    return formatDate(value);
  };

  // 為螢幕閱讀器生成資料摘要
  const generateDataSummary = () => {
    if (!data || data.length === 0) return t("summary").split(",")[0]; // Fallback or dedicated noData string
    const totalHours = data.reduce((sum, d) => sum + d.totalHours, 0);
    const totalSessions = data.reduce((sum, d) => sum + d.sessionCount, 0);
    return t("summary", {
      count: data.length,
      unit: granularity === "day" ? t("unitDay") : t("unitWeek"),
      hours: totalHours.toFixed(1),
      sessions: totalSessions,
    });
  };

  return (
    <figure
      className="w-full text-gray-600 dark:text-gray-300"
      role="img"
      aria-label={t("ariaLabel", { summary: generateDataSummary() })}
    >
      <SafeResponsiveContainer height={300}>
        <LineChart data={data} margin={{ top: 5, right: 30, left: 20, bottom: 5 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#374151" />
          <XAxis
            dataKey="date"
            tickFormatter={formatXAxis}
            stroke="currentColor"
            tick={{ fill: "currentColor" }}
            style={{ fontSize: "12px" }}
          />
          <YAxis
            stroke="currentColor"
            tick={{ fill: "currentColor" }}
            style={{ fontSize: "12px" }}
            label={{
              value: t("yAxis"),
              angle: -90,
              position: "insideLeft",
              style: { fill: "currentColor" },
            }}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: "#1f2937",
              border: "1px solid #374151",
              borderRadius: "8px",
              color: "#f9fafb",
            }}
            labelFormatter={(value) => t("tooltipDate", { date: formatDate(value as string) })}
            formatter={(value, name) => {
              const val = (value as number) ?? 0;
              if (name === "totalHours")
                return [t("tooltipHours", { value: val }), t("labelHours")];
              if (name === "sessionCount")
                return [t("tooltipSessions", { value: val }), t("labelSessions")];
              return [val, name];
            }}
            itemStyle={{ color: "#f9fafb" }}
            animationDuration={300}
            animationEasing="ease-in-out"
          />
          <Legend
            formatter={(value) => {
              const label =
                value === "totalHours"
                  ? t("legendHours")
                  : value === "sessionCount"
                    ? t("legendSessions")
                    : value;
              return <span className="text-gray-600 dark:text-gray-300">{label}</span>;
            }}
          />
          <Line
            type="monotone"
            dataKey="totalHours"
            stroke="#3b82f6"
            strokeWidth={2}
            dot={{ fill: "#3b82f6", r: 4 }}
            activeDot={{ r: 6 }}
            animationDuration={1500}
            animationBegin={0}
            animationEasing="ease-in-out"
          />
          <Line
            type="monotone"
            dataKey="sessionCount"
            stroke="#10b981"
            strokeWidth={2}
            dot={{ fill: "#10b981", r: 4 }}
            activeDot={{ r: 6 }}
            animationDuration={1500}
            animationBegin={200}
            animationEasing="ease-in-out"
          />
        </LineChart>
      </SafeResponsiveContainer>
      <figcaption className="sr-only">{t("figcaption")}</figcaption>
    </figure>
  );
}
