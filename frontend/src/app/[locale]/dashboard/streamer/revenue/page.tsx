"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { ArrowLeft, RefreshCw, Loader2 } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useParams } from "next/navigation";
import { toast } from "sonner";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { exportRevenue, revenueKeys, syncRevenue } from "@/lib/api/revenue";
import type { HttpClientError } from "@/lib/api/httpClient";
import { reauthToastOptions } from "@/lib/reauth-toast";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";
import { RevenueExportMenu } from "./RevenueExportMenu";
// 直接從 ChartStates 引入（不含 recharts），勿經 charts barrel
import { ChartLoading } from "@/features/streamer-dashboard/charts/ChartStates";
import { withChartBoundary } from "@/features/streamer-dashboard/charts/ChartChunkBoundary";
import { StreamerAuthGate } from "../StreamerAuthGate";

// 圖表元件含 recharts，改 dynamic 懶載入，避免進頁面首載 chunk
// （比照 streamer/page.tsx 的寫法）；分頁未切到時也不必下載。
// fallback 高 h-32（128）對齊三面板 chunk 到達後首次 render 的
// 內部 py-12 spinner（query 掛載後才開始），不用最終高度的大 min-h
// ——那會變成大佔位→128→最終高跳兩次；面板後無內容、CLS 本就有限，
// 內部 128→最終高的既有跳動列殘餘。
// 三面板各包各的局部 error boundary（共用一個會讓錯誤狀態跨
// 分頁殘留），錯誤卡同 fallback 高 h-32（緊湊版面放得下）。
const SubscriptionStats = withChartBoundary(
  dynamic(
    () =>
      import("@/features/streamer-dashboard/charts/SubscriptionStats").then(
        (mod) => mod.SubscriptionStats
      ),
    { ssr: false, loading: () => <ChartLoading className="h-32" /> }
  ),
  "revenue-subscriptions",
  "h-32",
  ["days"]
);
const BitsStats = withChartBoundary(
  dynamic(
    () => import("@/features/streamer-dashboard/charts/BitsStats").then((mod) => mod.BitsStats),
    { ssr: false, loading: () => <ChartLoading className="h-32" /> }
  ),
  "revenue-bits",
  "h-32",
  ["days"]
);
const RevenueOverview = withChartBoundary(
  dynamic(
    () =>
      import("@/features/streamer-dashboard/charts/RevenueOverview").then(
        (mod) => mod.RevenueOverview
      ),
    { ssr: false, loading: () => <ChartLoading className="h-32" /> }
  ),
  "revenue-overview",
  "h-32"
);

const REVENUE_TABS = [
  ["overview", "bg-green-700"],
  ["subscriptions", "bg-purple-600"],
  ["bits", "bg-orange-700"],
] as const;

// 內容抽成 RevenueContent 由 StreamerAuthGate 包住，auth 確認
// 是 streamer 前面板不掛載不抓、sync/export 鈕不存在（見 gate 註解）。
function RevenueContent() {
  const t = useTranslations("streamer.revenue");
  const tStreamer = useTranslations("streamer");
  const params = useParams();
  const locale = (params?.locale as string) || "zh-TW";

  const [activeTab, setActiveTab] = useState<"overview" | "subscriptions" | "bits">("overview");
  const [days, setDays] = useState(30);
  // 同步完成 epoch，經 resetSignal 觸發面板 boundary 重置
  // （見 syncMutation onSuccess 三步）。
  const [syncEpoch, setSyncEpoch] = useState(0);
  const queryClient = useQueryClient();
  const apiErrorMessage = useApiErrorMessage();

  // 同步/匯出改 useMutation；同步成功失效
  // revenue query 重抓，取代舊 refreshKey 重掛元件。錯誤分流（504/
  // 507/授權失效/403/details）與遷移前一致，改讀 HttpClientError。
  const syncMutation = useMutation({
    mutationFn: syncRevenue,
    onSuccess: () => {
      toast.success(t("syncSuccess"));
      void queryClient.invalidateQueries({ queryKey: revenueKeys.all });
      // 面板 render throw 時 boundary fallback 取代面板、
      // useQuery observer 卸載，query 變 inactive，invalidate 只
      // 標 stale 不重抓，days 不變也不重置，錯誤卡卡到 reload
      // （壞快取還在時切分頁重掛也一樣：首次 render 就 throw、
      // 從未訂閱，不會觸發重抓）。移除 inactive 的 revenue
      // query（崩潰面板與其他分頁/天數的快取；健康 active 面板
      // 不受影響、只被上方 invalidate 背景重抓），再遞增
      // syncEpoch 經 resetSignal 重置 boundary，面板重掛無快取
      // 走 spinner 重抓新資料。代價：同步後切其他分頁先 spinner。
      queryClient.removeQueries({ queryKey: revenueKeys.all, type: "inactive" });
      setSyncEpoch((epoch) => epoch + 1);
    },
    onError: (error) => {
      const { status, code, details, retryAfterMs } = (error ?? {}) as Partial<HttpClientError>;
      const errorString = error instanceof Error ? error.message : undefined;
      console.error("Sync failed:", { status, code, error: errorString, details });
      // 原比對 "timeout" 但逾時訊息是 "timed out" 永遠不中，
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
        toast.error(t("syncAuthError"), reauthToastOptions(tStreamer("reauthorizeButton")));
      } else if (status === 403) {
        toast.error(t("syncPermissionError") || "Requires Affiliate/Partner status");
      } else if (status === 429) {
        // 限流期間重試只會繼續失敗，要說明等多久；讀不到 Retry-After
        // 時退回一般限流文案
        const minutes = Math.ceil((retryAfterMs ?? 0) / 60_000);
        toast.error(minutes > 0 ? t("syncRateLimited", { minutes }) : apiErrorMessage(error));
      } else {
        // 不再把後端 details 英文細節串進 toast
        toast.error(t("syncError"));
      }
    },
  });
  const syncing = syncMutation.isPending;
  const handleSync = () => syncMutation.mutate();

  // days 必須跟 format 一起當 mutation variables。原寫法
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
      // 原直接串英文 error.message，改依 code/status 在地化
      toast.error(`${t("exportError")}: ${apiErrorMessage(error)}`);
    },
  });
  const exporting = exportMutation.isPending;
  const handleExport = (format: "csv" | "pdf") => {
    exportMutation.mutate({ format, days });
  };

  return (
    // 本頁寫死深底、兩主題不切換；加 dark 使共用元件（ChartLoading/
    // ChartChunkBoundary 錯誤卡）的 dark: token 在淺色主題也走深色版，
    // 否則淺色 token（gray-600/red-700）疊深底對比不足。
    <main className="dark min-h-screen bg-gradient-to-br from-gray-900 via-gray-800 to-gray-900">
      {/* 補 main 地標（原 div，版面不變） */}
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-8">
          <div className="flex items-center gap-4">
            {/* 圖示返回連結補可讀名稱（沿用 streamer.backToDashboard） */}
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
              aria-label={tStreamer("datePicker.select")}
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
              className="flex items-center gap-2 px-4 py-2 bg-purple-600 hover:bg-purple-700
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

            {/* 匯出按鈕下拉選單（抽 RevenueExportMenu） */}
            <RevenueExportMenu exporting={exporting} onExport={handleExport} />
          </div>
        </div>

        {/* Tab 切換（aria-pressed 表選取狀態） */}
        <div className="flex gap-2 mb-6">
          {REVENUE_TABS.map(([tab, activeClass]) => (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              aria-pressed={activeTab === tab}
              className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                activeTab === tab
                  ? `${activeClass} text-white`
                  : "bg-gray-800 text-gray-400 hover:text-white"
              }`}
            >
              {t(tab)}
            </button>
          ))}
        </div>

        {/* 內容區域 */}
        <div className="bg-gray-800/30 rounded-2xl p-6 border border-gray-700/50">
          {activeTab === "overview" && <RevenueOverview resetSignal={syncEpoch} />}
          {activeTab === "subscriptions" && (
            <SubscriptionStats days={days} resetSignal={syncEpoch} />
          )}
          {activeTab === "bits" && <BitsStats days={days} resetSignal={syncEpoch} />}
        </div>
      </div>
    </main>
  );
}

export default function RevenuePage() {
  return (
    // gate 畫面同本頁寫死深底，淺色主題不先淺後深閃。
    <StreamerAuthGate className="dark bg-gradient-to-br from-gray-900 via-gray-800 to-gray-900">
      <RevenueContent />
    </StreamerAuthGate>
  );
}
