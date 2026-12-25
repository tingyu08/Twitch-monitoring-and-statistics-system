"use client";

import { useTranslations } from "next-intl";
import { useQuery } from "@tanstack/react-query";
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend } from "recharts";
import { SafeResponsiveContainer } from "@/components/charts/SafeResponsiveContainer";
import { Loader2, TrendingUp, Users, DollarSign, AlertCircle } from "lucide-react";
import { getRevenueSubscriptions, revenueKeys, revenueQueryOptions } from "@/lib/api/revenue";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";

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
  const error = subscriptionsQuery.isError ? apiErrorMessage(subscriptionsQuery.error) : null;

  // 計算摘要統計
  const latestData = data[data.length - 1];
  const firstData = data[0];
  const growthRate =
    latestData && firstData && firstData.totalSubscribers > 0
      ? (
          ((latestData.totalSubscribers - firstData.totalSubscribers) /
            firstData.totalSubscribers) *
          100
        ).toFixed(1)
      : "0";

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
      <div className="text-center py-12 text-gray-400">
        <AlertCircle className="w-12 h-12 mx-auto mb-4 opacity-50" />
        <p>{error}</p>
      </div>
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
    <div className="space-y-6">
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
              <Legend />
              <Bar dataKey="tier1Count" name="Tier 1" stackId="a" fill="#8B5CF6" />
              <Bar dataKey="tier2Count" name="Tier 2" stackId="a" fill="#6366F1" />
              <Bar dataKey="tier3Count" name="Tier 3" stackId="a" fill="#4F46E5" />
            </BarChart>
          </SafeResponsiveContainer>
        </div>
      </div>

      {/* 注意事項 */}
      <p className="text-xs text-gray-500 text-center">{t("revenueDisclaimer")}</p>
    </div>
  );
}
