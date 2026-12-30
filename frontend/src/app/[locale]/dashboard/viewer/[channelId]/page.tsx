"use client";

import { useEffect, useMemo } from "react";

import { useRouter, useParams } from "next/navigation";

import { useTranslations } from "next-intl";

import { useAuthSession } from "@/features/auth/AuthContext";
import { ChannelVideosSection } from "@/features/viewer-dashboard/components/ChannelVideosSection";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";
import { claimAlertSlot } from "@/lib/alertSlot";

import { ChannelChatSection, ChannelGameSection, ChannelWatchTrend } from "./ChannelChartSections";
import { ChannelProfileHeader } from "./ChannelProfileHeader";
import { ChannelSummaryCards } from "./ChannelSummaryCards";
import { ChannelTimeRangeBar } from "./ChannelTimeRangeBar";
import { ChannelViewerTrendsSection } from "./ChannelViewerTrendsSection";
import { useChannelDetailRange } from "./useChannelDetailRange";
import { useStreamDialogs } from "./useStreamDialogs";

// 自本檔抽出 useChannelDetailRange/useStreamDialogs 與
// 同目錄子元件（JSX/文案/effect 順序不變），移出 eslint 凍結上限表。
// 地標結構維持：外層 div、麵包屑 header 在 main 外、內容區為唯一 main。
export default function ViewerChannelStatsPage() {
  const t = useTranslations();
  const params = useParams<{ channelId: string }>();
  const channelId = params?.channelId;
  const router = useRouter();
  const { user, loading: authLoading, authUnknown } = useAuthSession();
  const dialogs = useStreamDialogs();
  const {
    stats,
    messageStats,
    gameStats,
    viewerTrends,
    hiddenSections,
    loading,
    showSpinner,
    pageError,
    timeRange,
    customRange,
    shownRange,
    selectorResetKey,
    rangeError,
    handleRangeChange,
    handleCustomRangeChange,
  } = useChannelDetailRange(t, channelId);

  const dailyStats = stats?.dailyStats;
  const chartData = useMemo(
    () =>
      (dailyStats ?? []).map((stat) => ({
        date: stat.date.slice(5),
        watchHours: stat.watchHours,
        messageCount: stat.messageCount,
        emoteCount: stat.emoteCount,
      })),
    [dailyStats]
  );

  const apiErrorMessage = useApiErrorMessage();
  // 原直接顯示英文 message，改依 code/status 在地化
  const error = pageError ? apiErrorMessage(pageError) : null;

  // 重定向未登入使用者
  useEffect(() => {
    if (!authLoading && !user && !authUnknown) {
      router.push("/");
    }
  }, [authLoading, user, authUnknown, router]);

  // authLoading 不再早退卸載選擇器。真實路徑是 getMe 暫時失敗進
  // authUnknown 後的背景重試（user 仍 null、loading 翻 true），舊早退整頁
  // spinner 卸載子樹、焦點與 DateRangePicker 狀態遺失。改以身分封鎖判斷：
  // 未登入且非 authUnknown（初載/登出/401）才 spinner 擋內容（登出導頁前
  // 也不再閃舊資料）；authUnknown 重試中續顯內容（同 reverting 的續顯方式）。
  const authBlocked = !user && !authUnknown;
  if (authBlocked || showSpinner) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-purple-600 dark:border-purple-400"></div>
      </main>
    );
  }

  // 有資料時背景重抓失敗不整頁錯誤，保留統計畫面等下一輪輪詢
  if (!stats) {
    return (
      <main className="min-h-screen flex flex-col items-center justify-center theme-text-primary">
        {/* 整頁錯誤走 alert 槽位（一般 claim），role 放 p 不
            蓋 main 地標；spinner 子節點是 div，此 p 真重掛。
            channel.noData 文案即「無法載入資料」（paused／缺
            channelId 亦屬失敗），一併播報。輪詢重抓保留此畫面
            不重掛（見 useRetainedQueryError）。 */}
        <p ref={claimAlertSlot} className="text-red-700 dark:text-red-300 mb-6 text-xl">
          {error || t("channel.noData")}
        </p>

        <button
          type="button"
          onClick={() => router.push("/dashboard/viewer")}
          className="px-6 py-2 theme-btn-primary rounded-xl transition-colors"
        >
          {t("channel.backToDashboard")}
        </button>
      </main>
    );
  }

  const { channel, summary } = stats;

  return (
    <div className="theme-main-bg theme-text-primary">
      {/* Header Bar */}

      <header className="border-b border-purple-300 dark:border-white/10 backdrop-blur-md bg-white/70 dark:bg-black/20 sticky top-0 z-40">
        <div className="max-w-7xl mx-auto px-4 py-3 flex items-center gap-2 text-sm theme-text-secondary">
          <button
            onClick={() => router.push("/dashboard/viewer")}
            className="hover:text-purple-600 dark:hover:text-purple-400 transition-colors"
          >
            {t("nav.viewerDashboard")}
          </button>

          <span>/</span>

          {/* 長頻道名須可斷行，否則手機整頁被撐寬、可橫向捲動 */}
          <span className="theme-text-primary wrap-anywhere">{channel.displayName}</span>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 py-8">
        {/* Channel Header */}

        <section className="mb-10 theme-header-card p-6">
          <ChannelProfileHeader
            t={t}
            channel={channel}
            onViewFootprint={() => router.push(`/dashboard/viewer/footprint/${channelId}`)}
          />
        </section>

        {/* 時間範圍選擇器 */}

        <ChannelTimeRangeBar
          t={t}
          selectorResetKey={selectorResetKey}
          timeRange={timeRange}
          customRange={customRange}
          shownTimeRange={shownRange.timeRange}
          shownCustomRange={shownRange.customRange}
          shownDisplayDays={shownRange.displayDays}
          rangeError={rangeError}
          loading={loading}
          onRangeChange={handleRangeChange}
          onCustomRangeChange={handleCustomRangeChange}
        />

        {/* 觀看統計摘要 */}

        <ChannelSummaryCards t={t} summary={summary} />

        {/* 聊天與互動統計 */}

        <ChannelChatSection t={t} messageStats={messageStats} hiddenSections={hiddenSections} />

        {/* 觀看時數趨勢圖 */}

        {!hiddenSections.includes("watchTimeDistribution") && (
          <ChannelWatchTrend
            t={t}
            chartData={chartData}
            timeRange={shownRange.timeRange}
            customRange={shownRange.customRange}
            displayDays={shownRange.displayDays}
          />
        )}

        {/* 遊戲與分類統計 */}

        <ChannelGameSection t={t} gameStats={gameStats} loading={loading} />

        {/* 觀眾人數趨勢與直播對話框 */}

        <ChannelViewerTrendsSection
          viewerTrends={viewerTrends}
          loading={loading}
          channelId={channelId}
          dialogs={dialogs}
        />

        {/* 影片與剪輯列表 */}

        {channelId && <ChannelVideosSection channelId={channelId} />}
      </main>
    </div>
  );
}
