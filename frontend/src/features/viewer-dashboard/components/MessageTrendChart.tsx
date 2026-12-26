"use client";

import { MessageDailyStat } from "@/lib/api/viewer";
import { Bar, BarChart, Tooltip, XAxis, YAxis, CartesianGrid, Legend } from "recharts";
import { SafeResponsiveContainer } from "@/components/charts/SafeResponsiveContainer";
import { formatMonthDay } from "@/lib/utils/format-date";
import { useTranslations } from "next-intl";

interface MessageTrendChartProps {
  data: MessageDailyStat[];
  height?: number;
}

export function MessageTrendChart({ data, height = 350 }: MessageTrendChartProps) {
  const t = useTranslations("stats");

  if (!data || data.length === 0) {
    // ABX：空狀態同有資料卡片高 466（標題區 90+圖 350+pb 24+邊框 2），
    // 與 dynamic fallback 一致；兩圖皆空（無留言 viewer 的常態）時
    // 不再 466→350 把下方內容上移（單欄 232、md 同列 116）。
    return (
      <div className="flex h-[466px] w-full items-center justify-center rounded-xl border border-border bg-card text-card-foreground shadow p-4">
        <p className="text-muted-foreground">{t("noTrendData")}</p>
      </div>
    );
  }

  return (
    <div
      className="rounded-xl border border-border bg-card text-card-foreground shadow"
      aria-label="Message Trend Chart"
    >
      <div className="p-6 flex flex-col space-y-1.5">
        <h3 className="font-semibold leading-none tracking-tight">{t("messageTrendTitle")}</h3>
        <p className="text-sm text-muted-foreground">{t("messageTrendDesc")}</p>
      </div>
      <div className="p-6 pt-0 pl-0 text-gray-600 dark:text-gray-300">
        <SafeResponsiveContainer height={height}>
          <BarChart data={data}>
            <CartesianGrid strokeDasharray="3 3" vertical={false} />
            <XAxis
              dataKey="date"
              stroke="currentColor"
              tick={{ fill: "currentColor" }}
              fontSize={12}
              tickLine={false}
              axisLine={false}
              tickFormatter={(value) => {
                // 第 3 輪審查 L1：後端給的是 UTC 的 YYYY-MM-DD；以前用 new Date()
                // 再取本地 getMonth()/getDate()，UTC 以西的時區會少一天。
                return formatMonthDay(value);
              }}
            />
            <YAxis
              stroke="currentColor"
              tick={{ fill: "currentColor" }}
              fontSize={12}
              tickLine={false}
              axisLine={false}
              tickFormatter={(value) => `${value}`}
            />
            <Tooltip
              contentStyle={{
                borderRadius: "8px",
                border: "1px solid #e2e8f0",
              }}
              labelStyle={{ color: "#334155", fontWeight: "bold" }}
              itemStyle={{ color: "#1e293b" }}
            />
            <Legend
              formatter={(value) => (
                <span className="text-gray-600 dark:text-gray-300">{value}</span>
              )}
            />
            <Bar
              dataKey="chatMessages"
              name={t("interactionTypes.chat")}
              stackId="a"
              fill="#3b82f6"
              radius={[0, 0, 4, 4]}
            />
            <Bar
              dataKey="subscriptions"
              name={t("interactionTypes.sub")}
              stackId="a"
              fill="#8b5cf6"
            />
            <Bar
              dataKey="cheers"
              name={t("interactionTypes.cheer")}
              stackId="a"
              fill="#eab308"
              radius={[4, 4, 0, 0]}
            />
          </BarChart>
        </SafeResponsiveContainer>
      </div>
    </div>
  );
}
