"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { ArrowLeft, Download, RefreshCw, Loader2, ChevronDown } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useParams } from "next/navigation";
import { toast } from "sonner";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { exportRevenue, revenueKeys, syncRevenue } from "@/lib/api/revenue";
import type { HttpClientError } from "@/lib/api/httpClient";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";

// 圖表元件含 recharts，改 dynamic 懶載入，避免進頁面首載 chunk
// （比照 streamer/page.tsx 的寫法）；分頁未切到時也不必下載。
const SubscriptionStats = dynamic(
  () =>
    import("@/features/streamer-dashboard/charts/SubscriptionStats").then(
      (mod) => mod.SubscriptionStats
    ),
  { ssr: false }
);
const BitsStats = dynamic(
  () => import("@/features/streamer-dashboard/charts/BitsStats").then((mod) => mod.BitsStats),
  { ssr: false }
);
const RevenueOverview = dynamic(
  () =>
    import("@/features/streamer-dashboard/charts/RevenueOverview").then(
      (mod) => mod.RevenueOverview
    ),
  { ssr: false }
);

export default function RevenuePage() {
  const t = useTranslations("streamer.revenue");
  const tStreamer = useTranslations("streamer");
  const tCommon = useTranslations("common");
  const params = useParams();
  const locale = (params?.locale as string) || "zh-TW";

  const [activeTab, setActiveTab] = useState<"overview" | "subscriptions" | "bits">("overview");
  const [days, setDays] = useState(30);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const queryClient = useQueryClient();
  const apiErrorMessage = useApiErrorMessage();

  // 第 6 輪審查 VQ（ARC-6）：同步/匯出改 useMutation；同步成功失效
  // revenue query 重抓，取代舊 refreshKey 重掛元件。錯誤分流（504/
  // 507/授權失效/403/details）與遷移前一致，改讀 HttpClientError。
  const syncMutation = useMutation({
    mutationFn: syncRevenue,
    onSuccess: () => {
      toast.success(t("syncSuccess"));
      void queryClient.invalidateQueries({ queryKey: revenueKeys.all });
    },
    onError: (error) => {
      const { status, code, details } = (error ?? {}) as Partial<HttpClientError>;
      const errorString = error instanceof Error ? error.message : undefined;
      console.error("Sync failed:", { status, code, error: errorString, details });
      // VV（ERR-4）：原比對 "timeout" 但逾時訊息是 "timed out" 永遠不中，
      // 改用 code 判斷（REQUEST_TIMEOUT/QUERY_TIMEOUT）
      if (status === 504 || code === "REQUEST_TIMEOUT" || code === "QUERY_TIMEOUT") {
        toast.error(t("syncTimeout") || "Sync timeout - please try again");
      } else if (status === 507) {
        // 訂閱數量超限錯誤
        toast.error(
          t("subscriptionLimitExceeded") ||
            "Channel has too many subscribers. Please contact support for enterprise solutions."
        );
      } else if (code === "TWITCH_REAUTH_REQUIRED" || status === 401) {
        // 後端 Twitch 授權失效回 403 + code，必須在一般 403 分支之前判斷。
        toast.error(t("syncAuthError") || "Please re-login to sync");
      } else if (status === 403) {
        toast.error(t("syncPermissionError") || "Requires Affiliate/Partner status");
      } else {
        // VV（ERR-4）：不再把後端 details 英文細節串進 toast
        toast.error(t("syncError"));
      }
    },
  });
  const syncing = syncMutation.isPending;
  const handleSync = () => syncMutation.mutate();

  // WD（TEST-5）：days 必須跟 format 一起當 mutation variables。原寫法
  // onSuccess 讀 render 當下的 days state，匯出進行中改天數會讓檔名
  // 變新天數、內容仍是請求當下的天數。
  const exportMutation = useMutation({
    mutationFn: ({ format, days: exportDays }: { format: "csv" | "pdf"; days: number }) =>
      exportRevenue(format, exportDays),
    onSuccess: (blob, { format, days: exportDays }) => {
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `revenue-report-${exportDays}days.${format}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);
      toast.success(t("exportSuccess"));
    },
    onError: (error) => {
      console.error("Export error:", error);
      // VV（ERR-4）：原直接串英文 error.message，改依 code/status 在地化
      toast.error(`${t("exportError")}: ${apiErrorMessage(error)}`);
    },
  });
  const exporting = exportMutation.isPending;
  const handleExport = (format: "csv" | "pdf" = "csv") => {
    setShowExportMenu(false);
    exportMutation.mutate({ format, days });
  };

  return (
    <main className="min-h-screen bg-gradient-to-br from-gray-900 via-gray-800 to-gray-900">
      {/* ZZ：補 main 地標（原 div，版面不變） */}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-8">
          <div className="flex items-center gap-4">
            {/* ZZ：圖示返回連結補可讀名稱（沿用 streamer.backToDashboard） */}
            <Link
              href={`/${locale}/dashboard/streamer`}
              aria-label={tStreamer("backToDashboard")}
              className="p-2 rounded-lg bg-gray-800 hover:bg-gray-700 transition-colors"
            >
              <ArrowLeft className="w-5 h-5 text-gray-400" />
            </Link>
            <div>
              <h1 className="text-2xl font-bold text-white">{t("title")}</h1>
              <p className="text-gray-400 text-sm">{t("subtitle")}</p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {/* 時間範圍選擇 */}
            <select
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
              className="px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white text-sm"
            >
              <option value={7}>{t("days7")}</option>
              <option value={30}>{t("days30")}</option>
              <option value={90}>{t("days90")}</option>
            </select>

            {/* 同步按鈕 */}
            <button
              onClick={handleSync}
              disabled={syncing}
              className="flex items-center gap-2 px-4 py-2 bg-purple-600 hover:bg-purple-500
                         text-white rounded-lg text-sm font-medium transition-colors
                         disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {syncing ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4" />
              )}
              {t("sync")}
            </button>

            {/* 匯出按鈕下拉選單 */}
            <div className="relative">
              <button
                onClick={() => setShowExportMenu(!showExportMenu)}
                disabled={exporting}
                className="flex items-center gap-2 px-4 py-2 bg-green-600 hover:bg-green-500
                           text-white rounded-lg text-sm font-medium transition-colors
                           disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {exporting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4" />
                )}
                {t("export")}
                <ChevronDown className="w-4 h-4" />
              </button>
              {showExportMenu && (
                <div className="absolute right-0 mt-2 w-40 bg-gray-800 border border-gray-700 rounded-lg shadow-lg z-10">
                  <button
                    onClick={() => handleExport("csv")}
                    className="w-full px-4 py-2 text-left text-sm text-white hover:bg-gray-700 rounded-t-lg"
                  >
                    📊 CSV {t("exportFormat")}
                  </button>
                  <button
                    onClick={() => handleExport("pdf")}
                    className="w-full px-4 py-2 text-left text-sm text-white hover:bg-gray-700 rounded-b-lg"
                  >
                    📄 PDF {t("exportFormat")}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Tab 切換 */}
        <div className="flex gap-2 mb-6">
          <button
            onClick={() => setActiveTab("overview")}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              activeTab === "overview"
                ? "bg-green-600 text-white"
                : "bg-gray-800 text-gray-400 hover:text-white"
            }`}
          >
            {t("overview")}
          </button>
          <button
            onClick={() => setActiveTab("subscriptions")}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              activeTab === "subscriptions"
                ? "bg-purple-600 text-white"
                : "bg-gray-800 text-gray-400 hover:text-white"
            }`}
          >
            {t("subscriptions")}
          </button>
          <button
            onClick={() => setActiveTab("bits")}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              activeTab === "bits"
                ? "bg-orange-600 text-white"
                : "bg-gray-800 text-gray-400 hover:text-white"
            }`}
          >
            {t("bits")}
          </button>
        </div>

        {/* 內容區域 */}
        <div className="bg-gray-800/30 rounded-2xl p-6 border border-gray-700/50">
          {activeTab === "overview" && <RevenueOverview />}
          {activeTab === "subscriptions" && <SubscriptionStats days={days} />}
          {activeTab === "bits" && <BitsStats days={days} />}
        </div>
      </div>
    </main>
  );
}
