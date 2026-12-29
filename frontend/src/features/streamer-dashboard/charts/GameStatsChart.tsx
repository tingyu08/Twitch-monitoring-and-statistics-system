"use client";

import { useEffect, useState } from "react";
import { getStreamerGameStats, type GameStats } from "@/lib/api/streamer";
import { BarChart, Bar, XAxis, YAxis, Tooltip, Cell, LabelList } from "recharts";
import { SafeResponsiveContainer } from "@/components/charts/SafeResponsiveContainer";
import { ChartLoading, ChartError, ChartEmpty } from "./ChartStates";
import { useTranslations } from "next-intl";

interface Props {
  range?: "7d" | "30d" | "90d";
  data?: GameStats[];
  loading?: boolean;
}

const COLORS = ["#8b5cf6", "#d946ef", "#f43f5e", "#ec4899", "#a855f7"];
const TOP_CATEGORY_COUNT = 5;

export function GameStatsChart({
  range = "30d",
  data: externalData,
  loading: externalLoading,
}: Props) {
  const t = useTranslations("streamer.charts");
  const [internalData, setInternalData] = useState<GameStats[]>([]);
  const [internalLoading, setInternalLoading] = useState(true);
  const [error, setError] = useState(false);
  // 重試只重跑這個 fetch，不整頁 reload
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    // 如果有傳外部數據，就不需要自己抓
    if (externalData) return;

    let mounted = true;
    setInternalLoading(true);
    setError(false);
    getStreamerGameStats(range)
      .then((res) => {
        if (mounted) {
          setInternalData(res);
          setError(false);
          setInternalLoading(false);
        }
      })
      .catch(() => {
        if (mounted) {
          setError(true);
          setInternalLoading(false);
        }
      });
    return () => {
      mounted = false;
    };
  }, [range, externalData, retryKey]);

  const isLoading = externalData ? externalLoading : internalLoading;
  const displayData = externalData || internalData;

  if (isLoading) return <ChartLoading />;
  // 錯誤不可顯示成「暫無遊戲統計」（那是空資料文案）
  if (error && !externalData)
    return (
      <ChartError error={t("gameStatsLoadFailed")} onRetry={() => setRetryKey((k) => k + 1)} />
    );
  if (displayData.length === 0) return <ChartEmpty description={t("noGameStatsDesc")} />;

  // 後端已依時數由高到低排序，取前幾筆即為時數最多的分類
  const chartData = displayData.slice(0, TOP_CATEGORY_COUNT);

  return (
    <div className="theme-card p-6">
      <div className="flex items-center justify-between mb-6">
        <h3 className="text-lg font-semibold theme-text-primary">
          {t("gameStats", { defaultMessage: "Category Performance" })}
        </h3>
      </div>

      {/* 口徑說明常駐可見（非 hover）：整場歸最後記錄到的分類。
          放進既有 250px 區、圖表 flex-1 收縮，卡片總高維持不變。 */}
      <div className="flex w-full h-[250px] flex-col text-gray-600 dark:text-gray-300">
        <p className="mb-1 text-xs theme-text-muted">{t("gameStatsBasis")}</p>
        <p className="mb-2 text-xs theme-text-muted">
          {t("gameStatsTop", { count: TOP_CATEGORY_COUNT })}
        </p>
        <div className="min-h-0 flex-1">
          <SafeResponsiveContainer width="100%" height="100%">
            <BarChart
              layout="vertical"
              data={chartData}
              // 右側留給長條末端的時數標籤，太窄會被 SVG 邊界裁掉
              margin={{ top: 5, right: 48, left: 40, bottom: 5 }}
            >
              <XAxis type="number" hide />
              <YAxis
                type="category"
                dataKey="gameName"
                width={100}
                tick={{ fill: "currentColor", fontSize: 12 }}
                interval={0}
              />
              <Tooltip
                cursor={{ fill: "transparent" }}
                contentStyle={{
                  backgroundColor: "#1f2937",
                  borderColor: "#374151",
                  color: "#e5e7eb", // gray-200 for title
                  borderRadius: "8px",
                }}
                itemStyle={{ color: "#c084fc" }} // purple-400 for value text
                formatter={(value) => [`${value ?? 0} hrs`, t("totalHours")]}
              />
              <Bar dataKey="totalHours" radius={[0, 4, 4, 0]} barSize={20}>
                {chartData.map((entry, index) => (
                  <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length] ?? "#8884d8"} />
                ))}
                {/* 數值必須常駐：X 軸隱藏，只靠提示框時觸控與鍵盤讀不到時數 */}
                <LabelList
                  dataKey="totalHours"
                  position="right"
                  fill="currentColor"
                  fontSize={12}
                />
              </Bar>
            </BarChart>
          </SafeResponsiveContainer>
        </div>
      </div>
    </div>
  );
}
