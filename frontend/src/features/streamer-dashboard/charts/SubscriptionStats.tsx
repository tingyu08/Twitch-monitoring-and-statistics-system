"use client";

import { useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend } from "recharts";
import { SafeResponsiveContainer } from "@/components/charts/SafeResponsiveContainer";
import { Loader2, TrendingUp, Users, DollarSign, AlertCircle } from "lucide-react";
import { getRevenueSubscriptions, revenueKeys, revenueQueryOptions } from "@/lib/api/revenue";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";
import { subscriptionGrowthRate } from "./revenueAggregates";
import { RevenueErrorState, RevenueRefreshNotice } from "./RevenueErrorState";

interface SubscriptionStatsProps {
  days?: number;
}

export function SubscriptionStats({ days = 30 }: SubscriptionStatsProps) {
  const t = useTranslations("streamer.revenue");
  // 第 6 輪審查 VQ（ARC-6）：改 useQuery，錯誤文案/不重試保持遷移前行為。
  const subscriptionsQuery = useQuery({
    queryKey: revenueKeys.subscriptions(days),
    queryFn: ({ signal }) => getRevenueSubscriptions(days, signal),
    ...revenueQueryOptions,
  });
  const data = subscriptionsQuery.data ?? [];
  const loading = subscriptionsQuery.isPending;
  const apiErrorMessage = useApiErrorMessage();
  // VV（ERR-4）：原硬寫英文，改依 code/status 在地化
  // ACN：有資料時背景重抓失敗續顯舊資料＋status 提示（重抓期間
  // 清空文字）；快取為空陣列時無內容可保護，維持錯誤卡，避免
  // 「沒有訂閱資料」誤導（BS）。
  const error =
    subscriptionsQuery.isError && data.length === 0
      ? apiErrorMessage(subscriptionsQuery.error)
      : null;
  const refreshNotice =
    subscriptionsQuery.isError && data.length > 0 && !subscriptionsQuery.isFetching
      ? t("refreshFailed", { reason: apiErrorMessage(subscriptionsQuery.error) })
      : null;

  const latestData = data[data.length - 1];
  const growthRate = subscriptionGrowthRate(data);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="w-8 h-8 text-purple-400 animate-spin" />
      </div>
    );
  }

  // 第 6 輪審查 BS：錯誤（含後端逾時 504）要顯示錯誤訊息，不能跟「沒有訂閱資料」
  // 共用同一個空狀態，否則使用者會以為真的沒有訂閱收入。
  if (error) {
    return (
      <RevenueErrorState
        icon={<AlertCircle className="w-12 h-12 mx-auto mb-4 opacity-50" />}
        message={error}
      />
    );
  }

  if (data.length === 0) {
    return (
      <div className="text-center py-12 text-gray-400">
        <Users className="w-12 h-12 mx-auto mb-4 opacity-50" />
        <p>{t("noSubData")}</p>
      </div>
    );
  }

  return (
    // ACN：flex gap 取代 space-y，常駐 sr-only 提示不撐出間距
    <div className="flex flex-col gap-6">
      <RevenueRefreshNotice message={refreshNotice} />
      {/* 摘要卡片 */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-gray-800/50 rounded-xl p-4 border border-gray-700/50">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-purple-500/20 rounded-lg">
              <Users className="w-5 h-5 text-purple-400" />
            </div>
            <div>
              <p className="text-sm text-gray-400">{t("totalSubs")}</p>
              <p className="text-2xl font-bold text-white">{latestData?.totalSubscribers || 0}</p>
            </div>
          </div>
        </div>

        <div className="bg-gray-800/50 rounded-xl p-4 border border-gray-700/50">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-green-500/20 rounded-lg">
              <TrendingUp className="w-5 h-5 text-green-400" />
            </div>
            <div>
              <p className="text-sm text-gray-400">{t("growth")}</p>
              <p
                className={`text-2xl font-bold ${
                  Number(growthRate) >= 0 ? "text-green-400" : "text-red-400"
                }`}
              >
                {Number(growthRate) >= 0 ? "+" : ""}
                {growthRate}%
              </p>
            </div>
          </div>
        </div>

        <div className="bg-gray-800/50 rounded-xl p-4 border border-gray-700/50">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-yellow-500/20 rounded-lg">
              <DollarSign className="w-5 h-5 text-yellow-400" />
            </div>
            <div>
              <p className="text-sm text-gray-400">{t("estRevenue")}</p>
              <p className="text-2xl font-bold text-white">
                ${latestData?.estimatedRevenue?.toFixed(2) || "0.00"}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* 層級分佈堆疊圖 */}
      <div className="bg-gray-800/50 rounded-xl p-6 border border-gray-700/50">
        <h3 className="text-lg font-semibold text-white mb-4">{t("tierDistribution")}</h3>
        <div className="h-[300px]">
          <SafeResponsiveContainer width="100%" height="100%">
            <BarChart data={data}>
              <CartesianGrid strokeDasharray="3 3" stroke="#374151" />
              <XAxis
                dataKey="date"
                stroke="#9CA3AF"
                tick={{ fill: "#9CA3AF", fontSize: 12 }}
                tickFormatter={(value) => value.slice(5)} // MM-DD
              />
              <YAxis stroke="#9CA3AF" tick={{ fill: "#9CA3AF", fontSize: 12 }} />
              <Tooltip
                contentStyle={{
                  backgroundColor: "#1F2937",
                  border: "1px solid #374151",
                  borderRadius: "8px",
                }}
                labelStyle={{ color: "#E5E7EB" }}
              />
              <Legend formatter={(value) => <span style={{ color: "#E5E7EB" }}>{value}</span>} />
              <Bar dataKey="tier1Count" name="Tier 1" stackId="a" fill="#8B5CF6" />
              <Bar dataKey="tier2Count" name="Tier 2" stackId="a" fill="#6366F1" />
              <Bar dataKey="tier3Count" name="Tier 3" stackId="a" fill="#4F46E5" />
            </BarChart>
          </SafeResponsiveContainer>
        </div>
      </div>

      {/* 注意事項 */}
      <p className="text-xs text-gray-400 text-center">{t("revenueDisclaimer")}</p>
    </div>
  );
}
