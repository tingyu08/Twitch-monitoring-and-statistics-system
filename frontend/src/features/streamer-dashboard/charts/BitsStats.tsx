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
} from "@/lib/api/revenue";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";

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
  const error =
    bitsQuery.isError || supportersQuery.isError
      ? apiErrorMessage(bitsQuery.error ?? supportersQuery.error)
      : null;

  // 計算總計
  const totalBits = data.reduce((sum, d) => sum + d.totalBits, 0);
  const totalRevenue = totalBits * 0.01;
  const totalEvents = data.reduce((sum, d) => sum + d.eventCount, 0);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="w-8 h-8 text-purple-400 animate-spin" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-center py-12 text-gray-400">
        <Zap className="w-12 h-12 mx-auto mb-4 opacity-50" />
        <p>{error}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* 摘要卡片 */}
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
            <div className="h-[250px] flex items-center justify-center text-gray-500">
              {t("noBitsData")}
            </div>
          )}
        </div>

        {/* Top 贊助者排行榜 */}
        <div className="bg-gray-800/50 rounded-xl p-6 border border-gray-700/50">
          <h3 className="text-lg font-semibold text-white mb-4 flex items-center gap-2">
            <Trophy className="w-5 h-5 text-yellow-400" />
            {t("topSupporters")}
          </h3>
          {topSupporters.length > 0 ? (
            <div className="space-y-3">
              {topSupporters.map((supporter, index) => (
                <div
                  key={supporter.userName}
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
                              ? "bg-orange-600 text-white"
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
                    <p className="text-xs text-gray-500">
                      {supporter.eventCount} {t("cheers")}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="h-[200px] flex items-center justify-center text-gray-500">
              {t("noSupporters")}
            </div>
          )}
        </div>
      </div>

      {/* 注意事項 */}
      <p className="text-xs text-gray-500 text-center">{t("revenueDisclaimer")}</p>
    </div>
  );
}
