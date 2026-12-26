"use client";

import { useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip } from "recharts";
import { SafeResponsiveContainer } from "@/components/charts/SafeResponsiveContainer";
import { Loader2, Zap, Trophy, TrendingUp } from "lucide-react";
import {
  getRevenueBits,
  getTopSupporters,
  revenueKeys,
  revenueQueryOptions,
  type TopSupporter,
} from "@/lib/api/revenue";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";
import { summarizeBits, type BitsSummary } from "./revenueAggregates";
import { RevenueErrorState, RevenueRefreshNotice } from "./RevenueErrorState";

// 第 6 輪審查 AAW：摘要卡與贊助者排行抽同檔子元件（JSX 逐字搬移、
// 自呼 useTranslations 同 namespace），主函式降至 150 行基準以下。
function BitsSummaryCards({ totalBits, totalRevenue, totalEvents }: BitsSummary) {
  const t = useTranslations("streamer.revenue");

  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
      <div className="bg-gray-800/50 rounded-xl p-4 border border-gray-700/50">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-orange-500/20 rounded-lg">
            <Zap className="w-5 h-5 text-orange-400" />
          </div>
          <div>
            <p className="text-sm text-gray-400">{t("totalBits")}</p>
            <p className="text-2xl font-bold text-white">{totalBits.toLocaleString()}</p>
          </div>
        </div>
      </div>

      <div className="bg-gray-800/50 rounded-xl p-4 border border-gray-700/50">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-green-500/20 rounded-lg">
            <TrendingUp className="w-5 h-5 text-green-400" />
          </div>
          <div>
            <p className="text-sm text-gray-400">{t("estRevenue")}</p>
            <p className="text-2xl font-bold text-white">${totalRevenue.toFixed(2)}</p>
          </div>
        </div>
      </div>

      <div className="bg-gray-800/50 rounded-xl p-4 border border-gray-700/50">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-blue-500/20 rounded-lg">
            <Trophy className="w-5 h-5 text-blue-400" />
          </div>
          <div>
            <p className="text-sm text-gray-400">{t("cheerEvents")}</p>
            <p className="text-2xl font-bold text-white">{totalEvents}</p>
          </div>
        </div>
      </div>
    </div>
  );
}

function TopSupportersCard({ supporters }: { supporters: TopSupporter[] }) {
  const t = useTranslations("streamer.revenue");

  return (
    <div className="bg-gray-800/50 rounded-xl p-6 border border-gray-700/50">
      <h3 className="text-lg font-semibold text-white mb-4 flex items-center gap-2">
        <Trophy className="w-5 h-5 text-yellow-400" />
        {t("topSupporters")}
      </h3>
      {supporters.length > 0 ? (
        <div className="space-y-3">
          {supporters.map((supporter, index) => (
            <div
              // ABJ：排名列無狀態，userName 可能重複（無名贊助者一律 Unknown）
              key={index}
              className="flex items-center justify-between p-3 bg-gray-900/50 rounded-lg"
            >
              <div className="flex items-center gap-3">
                <span
                  className={`w-6 h-6 rounded-full flex items-center justify-center text-sm font-bold ${
                    index === 0
                      ? "bg-yellow-500 text-black"
                      : index === 1
                        ? "bg-gray-400 text-black"
                        : index === 2
                          ? "bg-orange-700 text-white"
                          : "bg-gray-600 text-white"
                  }`}
                >
                  {index + 1}
                </span>
                <span className="text-white font-medium">{supporter.userName}</span>
              </div>
              <div className="text-right">
                <p className="text-orange-400 font-semibold">
                  {supporter.totalBits.toLocaleString()} Bits
                </p>
                <p className="text-xs text-gray-400">
                  {supporter.eventCount} {t("cheers")}
                </p>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="h-[200px] flex items-center justify-center text-gray-400">
          {t("noSupporters")}
        </div>
      )}
    </div>
  );
}

interface BitsStatsProps {
  days?: number;
}

export function BitsStats({ days = 30 }: BitsStatsProps) {
  const t = useTranslations("streamer.revenue");
  const bitsQuery = useQuery({
    queryKey: revenueKeys.bits(days),
    queryFn: ({ signal }) => getRevenueBits(days, signal),
    ...revenueQueryOptions,
  });
  const supportersQuery = useQuery({
    // key 帶 days：遷移前 days 變更時兩支請求一起重抓，任一失敗顯示
    // 錯誤；不帶 days 時 supporters 的舊錯誤會卡住換區間後的畫面。
    queryKey: [...revenueKeys.topSupporters(5), days],
    queryFn: ({ signal }) => getTopSupporters(5, signal),
    ...revenueQueryOptions,
  });
  const data = bitsQuery.data ?? [];
  const topSupporters = supportersQuery.data ?? [];
  const loading = bitsQuery.isPending || supportersQuery.isPending;
  const apiErrorMessage = useApiErrorMessage();
  // VV（ERR-4）：原硬寫英文，改依 code/status 在地化
  // ACN：兩支都有資料時背景重抓失敗續顯舊資料＋status 提示（任一
  // 重抓中清空文字）；任一首次失敗（無資料）整面板錯誤，文案取
  // 自真正擋住畫面的那支（原 bits 優先可能顯示背景錯誤而非
  // supporters 的首次失敗）。
  const blockingError =
    bitsQuery.isError && bitsQuery.data === undefined
      ? bitsQuery.error
      : supportersQuery.isError && supportersQuery.data === undefined
        ? supportersQuery.error
        : null;
  const error = blockingError ? apiErrorMessage(blockingError) : null;
  const refreshError = bitsQuery.error ?? supportersQuery.error;
  const refreshNotice =
    refreshError &&
    bitsQuery.data !== undefined &&
    supportersQuery.data !== undefined &&
    !bitsQuery.isFetching &&
    !supportersQuery.isFetching
      ? t("refreshFailed", { reason: apiErrorMessage(refreshError) })
      : null;

  const summary = summarizeBits(data);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="w-8 h-8 text-purple-400 animate-spin" />
      </div>
    );
  }

  if (error) {
    return (
      <RevenueErrorState
        icon={<Zap className="w-12 h-12 mx-auto mb-4 opacity-50" />}
        message={error}
      />
    );
  }

  return (
    // ACN：flex gap 取代 space-y，常駐 sr-only 提示不撐出間距
    <div className="flex flex-col gap-6">
      <RevenueRefreshNotice message={refreshNotice} />
      {/* 摘要卡片 */}
      <BitsSummaryCards {...summary} />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* 每日 Bits 柱狀圖 */}
        <div className="bg-gray-800/50 rounded-xl p-6 border border-gray-700/50">
          <h3 className="text-lg font-semibold text-white mb-4">{t("dailyBits")}</h3>
          {data.length > 0 ? (
            <div className="h-[250px]">
              <SafeResponsiveContainer width="100%" height="100%">
                <BarChart data={data}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#374151" />
                  <XAxis
                    dataKey="date"
                    stroke="#9CA3AF"
                    tick={{ fill: "#9CA3AF", fontSize: 12 }}
                    tickFormatter={(value) => value.slice(5)}
                  />
                  <YAxis stroke="#9CA3AF" tick={{ fill: "#9CA3AF", fontSize: 12 }} />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "#1F2937",
                      border: "1px solid #374151",
                      borderRadius: "8px",
                    }}
                    labelStyle={{ color: "#E5E7EB" }}
                    formatter={(value) => [(value ?? 0).toLocaleString(), "Bits"]}
                  />
                  <Bar dataKey="totalBits" fill="#F97316" radius={[4, 4, 0, 0]} />
                </BarChart>
              </SafeResponsiveContainer>
            </div>
          ) : (
            <div className="h-[250px] flex items-center justify-center text-gray-400">
              {t("noBitsData")}
            </div>
          )}
        </div>

        {/* Top 贊助者排行榜 */}
        <TopSupportersCard supporters={topSupporters} />
      </div>

      {/* 注意事項 */}
      <p className="text-xs text-gray-400 text-center">{t("revenueDisclaimer")}</p>
    </div>
  );
}
