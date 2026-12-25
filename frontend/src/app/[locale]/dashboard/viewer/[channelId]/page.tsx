"use client";

import { useState, useEffect, useCallback } from "react";

import dynamic from "next/dynamic";
import { useRouter, useParams } from "next/navigation";

import Image from "next/image";

import { useTranslations, useLocale } from "next-intl";

import { Clock, Eye, MessageSquare, Smile, Activity, Calendar, History } from "lucide-react";

import { useAuthSession } from "@/features/auth/AuthContext";
import { useApiErrorMessage } from "@/hooks/useApiErrorMessage";

import { isViewer } from "@/lib/api/auth";

import { MessageStatsSummary } from "@/features/viewer-dashboard/components/MessageStatsSummary";

import {
  TimeRangeSelector,
  getRangeDays,
  getCustomRangeDays,
  type TimeRange,
  type CustomDateRange,
} from "@/features/viewer-dashboard/components/TimeRangeSelector";

import { ChannelVideosSection } from "@/features/viewer-dashboard/components/ChannelVideosSection";
import { DaySessionsDialog } from "@/features/viewer-dashboard/components/DaySessionsDialog";
import type { ViewerTrendPoint } from "@/lib/api/viewer";
import { useChannelDetail } from "@/hooks/useViewer";

// 圖表元件含 recharts，改 dynamic 懶載入，避免進頁面首載 chunk
// （比照 streamer/page.tsx 的寫法）。
const MessageTrendChart = dynamic(
  () =>
    import("@/features/viewer-dashboard/components/MessageTrendChart").then(
      (mod) => mod.MessageTrendChart
    ),
  { ssr: false }
);
const InteractionBreakdownChart = dynamic(
  () =>
    import("@/features/viewer-dashboard/components/InteractionBreakdownChart").then(
      (mod) => mod.InteractionBreakdownChart
    ),
  { ssr: false }
);
const GameStatsChart = dynamic(
  () =>
    import("@/features/streamer-dashboard/charts/GameStatsChart").then((mod) => mod.GameStatsChart),
  { ssr: false }
);
const ViewerTrendsChart = dynamic(
  () =>
    import("@/features/viewer-dashboard/components/ViewerTrendsChart").then(
      (mod) => mod.ViewerTrendsChart
    ),
  { ssr: false }
);
const StreamHourlyDialog = dynamic(
  () =>
    import("@/features/viewer-dashboard/components/StreamHourlyDialog").then(
      (mod) => mod.StreamHourlyDialog
    ),
  { ssr: false }
);
const WatchTimeTrendChart = dynamic(
  () =>
    import("@/features/viewer-dashboard/components/WatchTimeTrendChart").then(
      (mod) => mod.WatchTimeTrendChart
    ),
  { ssr: false }
);

export default function ViewerChannelStatsPage() {
  const t = useTranslations();

  const locale = useLocale();

  const params = useParams<{ channelId: string }>();

  const channelId = params?.channelId;

  const router = useRouter();

  const { user, loading: authLoading, authUnknown } = useAuthSession();

  const [selectedStream, setSelectedStream] = useState<ViewerTrendPoint | null>(null);

  const [isHourlyModalOpen, setIsHourlyModalOpen] = useState(false);

  const [daySessionsList, setDaySessionsList] = useState<ViewerTrendPoint[]>([]);
  const [daySessionsDate, setDaySessionsDate] = useState<string | null>(null);
  const [isDaySessionsOpen, setIsDaySessionsOpen] = useState(false);

  const [timeRange, setTimeRange] = useState<TimeRange>("30");

  const [customRange, setCustomRange] = useState<CustomDateRange | null>(null);

  // 第 6 輪審查 CD：換範圍失敗時不要整頁錯誤（選擇器會跟著消失、無法切回）。
  // 記住上一個成功載入的範圍，失敗就退回去並在選擇器旁顯示錯誤；
  // 完全沒有成功過（首次載入失敗）才整頁錯誤。
  const [lastGoodRange, setLastGoodRange] = useState<{
    timeRange: TimeRange;
    customRange: CustomDateRange | null;
  } | null>(null);
  const [rangeError, setRangeError] = useState<string | null>(null);
  // 退回時重掛選擇器，清掉自訂日期選擇器內的舊選取與去重狀態，失敗的範圍可再重選。
  const [selectorResetKey, setSelectorResetKey] = useState(0);

  // 計算當前顯示的天數
  const getDisplayDays = () => {
    if (timeRange === "custom" && customRange) {
      return getCustomRangeDays(customRange);
    }
    return getRangeDays(timeRange);
  };

  // P1 優化：使用 React Query 管理頻道詳細資料，自動處理快取、去重和 race condition
  const {
    data: result,
    isLoading,
    isPlaceholderData,
    error: queryError,
  } = useChannelDetail(
    channelId || "",
    getDisplayDays(),
    timeRange === "custom" ? customRange : null
  );

  const apiErrorMessage = useApiErrorMessage();
  // VV（ERR-4）：原直接顯示英文 message，改依 code/status 在地化
  const error = queryError ? apiErrorMessage(queryError) : null;
  // 第 6 輪審查 BL：切換範圍時沿用舊資料（placeholder），只在完全沒有資料時才整頁
  // spinner；新範圍載入中改由選擇器 disabled 與圖表 loading 表示。
  const loading = isLoading || isPlaceholderData;

  // 解構資料
  const stats = result?.channelStats || null;
  const messageStats = result?.messageStats || null;
  const gameStats = result?.gameStats || null;
  const viewerTrends = result?.viewerTrends || null;

  // 第 6 輪審查 CD：目前範圍成功載入（非 placeholder、無錯誤）就記下來
  useEffect(() => {
    if (stats && !isPlaceholderData && !queryError) {
      // KF：不可在此清 rangeError，退回成功範圍的 render 會立刻清掉
      // 剛顯示的載入失敗訊息；只在使用者換範圍時清（handleRangeChange）
      setLastGoodRange((prev) =>
        prev && prev.timeRange === timeRange && prev.customRange === customRange
          ? prev
          : { timeRange, customRange }
      );
    }
  }, [stats, isPlaceholderData, queryError, timeRange, customRange]);

  // 第 6 輪審查 CD/JU：載入失敗且有可退回的範圍 → 退回並顯示行內錯誤。
  // 背景重抓失敗但已有資料（非 placeholder）不退回、不整頁錯誤。
  useEffect(() => {
    if (!queryError || !lastGoodRange) return;
    if (result && !isPlaceholderData) return;
    setRangeError(t("timeRange.loadFailed"));
    setTimeRange(lastGoodRange.timeRange);
    setCustomRange(lastGoodRange.customRange);
    setSelectorResetKey((k) => k + 1);
    // 只在錯誤出現時處理一次；lastGoodRange / t 變動不應重新觸發退回
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryError]);

  // 重定向未登入使用者
  useEffect(() => {
    if (!authLoading && !user && !authUnknown) {
      router.push("/");
    }
  }, [authLoading, user, authUnknown, router]);

  const handleRangeChange = (newRange: TimeRange) => {
    setRangeError(null);
    setTimeRange(newRange);

    if (newRange !== "custom") {
      setCustomRange(null);
    }
  };

  const handleCustomRangeChange = useCallback((range: CustomDateRange) => {
    setRangeError(null);
    setTimeRange("custom");
    setCustomRange((prev) =>
      prev &&
      prev.startDate.getTime() === range.startDate.getTime() &&
      prev.endDate.getTime() === range.endDate.getTime()
        ? prev
        : range
    );
  }, []);

  // 第 6 輪審查 CD：失敗但即將退回上一個成功範圍的那一幀，先顯示 spinner 而非整頁錯誤
  const revertingAfterError = !!queryError && !!lastGoodRange && !stats;

  if (authLoading || (isLoading && !result) || revertingAfterError) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-purple-600 dark:border-purple-400"></div>
      </main>
    );
  }

  // JU：有資料時背景重抓失敗不整頁錯誤，保留統計畫面等下一輪輪詢
  if (!stats) {
    return (
      <main className="min-h-screen flex flex-col items-center justify-center theme-text-primary">
        <p className="text-red-500 dark:text-red-400 mb-6 text-xl">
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

  const { channel, dailyStats, summary } = stats;

  const chartData = dailyStats.map((stat) => ({
    date: stat.date.slice(5),

    watchHours: stat.watchHours,

    messageCount: stat.messageCount,

    emoteCount: stat.emoteCount,
  }));

  return (
    <div className="theme-main-bg theme-text-primary">
      {/* ZZ：外層改 div、內容區改 main，使麵包屑 header 成 banner 地標 */}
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

          <span className="theme-text-primary">{channel.displayName}</span>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-4 py-8">
        {/* Channel Header */}

        <section className="mb-10 theme-header-card p-6">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
            <div className="flex items-center gap-6">
              <div className="relative">
                <Image
                  src={channel.avatarUrl}
                  alt={channel.displayName}
                  width={80}
                  height={80}
                  className="w-20 h-20 rounded-full border-4 border-purple-500/50 ring-4 ring-purple-500/20 object-cover shadow-xl"
                  priority
                />

                {channel.isLive && (
                  <span className="absolute -bottom-2 left-1/2 -translate-x-1/2 px-2 py-0.5 bg-red-600 text-white text-[10px] font-bold rounded-full uppercase tracking-wider border border-slate-800">
                    LIVE
                  </span>
                )}
              </div>

              <div>
                <h1 className="text-3xl theme-text-gradient mb-1 flex items-center gap-3">
                  {channel.displayName}

                  <span className="text-lg font-normal theme-text-muted font-mono">
                    @{channel.name}
                  </span>
                </h1>

                <a
                  href={`https://twitch.tv/${channel.name}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="theme-text-secondary text-sm flex items-center gap-1 hover:underline hover:text-purple-600 dark:hover:text-purple-300 transition-colors w-fit"
                >
                  {t("channel.goToWatch")}

                  <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                    />
                  </svg>
                </a>
              </div>
            </div>

            <button
              onClick={() => router.push(`/dashboard/viewer/footprint/${channelId}`)}
              className="px-5 py-2.5 theme-btn-primary rounded-xl shadow-lg shadow-purple-900/20 font-bold transition-[color,background-color,border-color,box-shadow,transform,opacity] transform hover:-translate-y-1 hover:shadow-purple-900/40 flex items-center gap-2 border border-white/10"
            >
              <span className="text-xl">🏆</span>

              {t("channel.viewFootprint")}
            </button>
          </div>
        </section>

        {/* 時間範圍選擇器 */}

        <div className="mb-6 flex items-center justify-between flex-wrap gap-4">
          <TimeRangeSelector
            key={selectorResetKey}
            currentRange={timeRange}
            onRangeChange={handleRangeChange}
            onCustomRangeChange={handleCustomRangeChange}
            disabled={loading}
          />

          <span className="text-sm theme-text-muted">
            {timeRange === "custom" && customRange ? (
              <>{t("timeRange.customRange", { days: getDisplayDays() })}</>
            ) : (
              <>{t("timeRange.showingDays", { days: getDisplayDays() })}</>
            )}
          </span>

          {/* 第 6 輪審查 CD：換範圍失敗的行內錯誤，頁面與選擇器保留 */}
          {rangeError && (
            <p role="alert" className="w-full text-sm text-red-600 dark:text-red-400">
              {rangeError}
            </p>
          )}
        </div>

        {/* 觀看統計摘要 */}

        <div className="mb-8">
          <h2 className="text-lg font-semibold theme-text-gradient mb-4">{t("stats.summary")}</h2>

          <div className="grid gap-4 grid-cols-2 md:grid-cols-4 lg:grid-cols-7">
            {/* 總觀看時數 */}

            <div className="relative overflow-hidden bg-blue-50 dark:bg-blue-500/10 backdrop-blur-sm rounded-xl border border-blue-200 dark:border-blue-500/20 p-3 sm:p-4 text-center group hover:border-blue-400 dark:hover:border-blue-500/40 transition-[color,background-color,border-color,box-shadow,transform,opacity]">
              <div className="relative z-10">
                <p className="text-xl sm:text-2xl font-bold text-blue-700 dark:text-blue-400">
                  {summary.totalWatchHours}
                </p>

                <p className="text-xs text-blue-600/70 dark:text-blue-300/70">
                  {t("stats.totalWatchHours")}
                </p>
              </div>

              <Clock className="absolute -right-4 -bottom-4 w-20 h-20 sm:w-24 sm:h-24 text-blue-500/5 group-hover:text-blue-500/10 transition-colors rotate-12 hidden sm:block" />
            </div>

            {/* 觀看次數 */}

            <div className="relative overflow-hidden bg-cyan-50 dark:bg-cyan-500/10 backdrop-blur-sm rounded-xl border border-cyan-200 dark:border-cyan-500/20 p-3 sm:p-4 text-center group hover:border-cyan-400 dark:hover:border-cyan-500/40 transition-[color,background-color,border-color,box-shadow,transform,opacity]">
              <div className="relative z-10">
                <p className="text-xl sm:text-2xl font-bold text-cyan-700 dark:text-cyan-400">
                  {summary.sessionCount}
                </p>

                <p className="text-xs text-cyan-600/70 dark:text-cyan-300/70">
                  {t("stats.watchCount")}
                </p>
              </div>

              <Eye className="absolute -right-4 -bottom-4 w-20 h-20 sm:w-24 sm:h-24 text-cyan-500/5 group-hover:text-cyan-500/10 transition-colors rotate-12 hidden sm:block" />
            </div>

            {/* 總留言數 */}

            <div className="relative overflow-hidden bg-green-50 dark:bg-green-500/10 backdrop-blur-sm rounded-xl border border-green-200 dark:border-green-500/20 p-3 sm:p-4 text-center group hover:border-green-400 dark:hover:border-green-500/40 transition-[color,background-color,border-color,box-shadow,transform,opacity]">
              <div className="relative z-10">
                <p className="text-xl sm:text-2xl font-bold text-green-700 dark:text-green-400">
                  {summary.totalMessages}
                </p>

                <p className="text-xs text-green-600/70 dark:text-green-300/70">
                  {t("stats.totalMessages")}
                </p>
              </div>

              <MessageSquare className="absolute -right-4 -bottom-4 w-20 h-20 sm:w-24 sm:h-24 text-green-500/5 group-hover:text-green-500/10 transition-colors rotate-12 hidden sm:block" />
            </div>

            {/* 表情符號 */}

            <div className="relative overflow-hidden bg-yellow-50 dark:bg-yellow-500/10 backdrop-blur-sm rounded-xl border border-yellow-200 dark:border-yellow-500/20 p-3 sm:p-4 text-center group hover:border-yellow-400 dark:hover:border-yellow-500/40 transition-[color,background-color,border-color,box-shadow,transform,opacity]">
              <div className="relative z-10">
                <p className="text-xl sm:text-2xl font-bold text-yellow-700 dark:text-yellow-400">
                  {summary.totalEmotes}
                </p>

                <p className="text-xs text-yellow-600/70 dark:text-yellow-300/70">
                  {t("stats.emotes")}
                </p>
              </div>

              <Smile className="absolute -right-4 -bottom-4 w-20 h-20 sm:w-24 sm:h-24 text-yellow-500/5 group-hover:text-yellow-500/10 transition-colors rotate-12 hidden sm:block" />
            </div>

            {/* 日均分鐘 */}

            <div className="relative overflow-hidden bg-purple-50 dark:bg-purple-500/10 backdrop-blur-sm rounded-xl border border-purple-200 dark:border-purple-500/20 p-3 sm:p-4 text-center group hover:border-purple-400 dark:hover:border-purple-500/40 transition-[color,background-color,border-color,box-shadow,transform,opacity]">
              <div className="relative z-10">
                <p className="text-xl sm:text-2xl font-bold text-purple-700 dark:text-purple-400">
                  {summary.averageWatchMinutesPerDay}
                </p>

                <p className="text-xs text-purple-600/70 dark:text-purple-300/70">
                  {t("stats.dailyAvgMinutes")}
                </p>
              </div>

              <Activity className="absolute -right-4 -bottom-4 w-20 h-20 sm:w-24 sm:h-24 text-purple-500/5 group-hover:text-purple-500/10 transition-colors rotate-12 hidden sm:block" />
            </div>

            {/* 首次觀看 */}

            <div className="relative overflow-hidden theme-card p-3 sm:p-4 text-center group hover:border-purple-400 transition-[color,background-color,border-color,box-shadow,transform,opacity]">
              <div className="relative z-10">
                <p className="text-base sm:text-lg font-semibold theme-text-primary">
                  {summary.firstWatchDate ? summary.firstWatchDate.slice(0, 10) : "-"}
                </p>

                <p className="text-xs theme-text-muted">{t("stats.firstWatch")}</p>
              </div>

              <Calendar className="absolute -right-4 -bottom-4 w-20 h-20 sm:w-24 sm:h-24 text-purple-500/5 group-hover:text-purple-500/10 transition-colors rotate-12 hidden sm:block" />
            </div>

            {/* 最後觀看 */}

            <div className="relative overflow-hidden theme-card p-3 sm:p-4 text-center group hover:border-purple-400 transition-[color,background-color,border-color,box-shadow,transform,opacity]">
              <div className="relative z-10">
                <p className="text-base sm:text-lg font-semibold theme-text-primary">
                  {summary.lastWatchDate ? summary.lastWatchDate.slice(0, 10) : "-"}
                </p>

                <p className="text-xs theme-text-muted">{t("stats.lastWatch")}</p>
              </div>

              <History className="absolute -right-4 -bottom-4 w-20 h-20 sm:w-24 sm:h-24 text-purple-500/5 group-hover:text-purple-500/10 transition-colors rotate-12 hidden sm:block" />
            </div>
          </div>
        </div>

        {/* 聊天與互動統計 */}

        {messageStats && (
          <div className="mb-8 animate-in fade-in slide-in-from-bottom-4 duration-500">
            <h2 className="text-lg font-semibold theme-text-gradient mb-4">
              {t("stats.chatAnalysis")}
            </h2>

            <MessageStatsSummary summary={messageStats.summary} />

            <div className="grid gap-6 md:grid-cols-3 mt-6">
              <div className="md:col-span-2">
                <MessageTrendChart data={messageStats.dailyBreakdown} />
              </div>

              <div>
                <InteractionBreakdownChart data={messageStats.interactionBreakdown} />
              </div>
            </div>
          </div>
        )}

        {/* 觀看時數趨勢圖 */}

        <div className="theme-card p-6 mb-8">
          <h2 className="text-lg font-semibold mb-6 theme-text-gradient">
            {t("stats.watchTrend")}

            {timeRange === "all"
              ? `（${t("stats.allData")}）`
              : `（${t("stats.pastDays", { days: getDisplayDays() })}）`}
          </h2>

          <div className="h-80">
            <WatchTimeTrendChart data={chartData} />
          </div>
        </div>

        {/* 遊戲與分類統計 */}

        {gameStats && gameStats.length > 0 && (
          <div className="mb-8">
            <h2 className="text-lg font-semibold theme-text-gradient mb-4">
              {t("streamer.charts.gameSelection")}
            </h2>

            <GameStatsChart data={gameStats} loading={loading} />
          </div>
        )}

        {/* 觀眾人數趨勢 */}

        {viewerTrends && (
          <div className="mb-8">
            <ViewerTrendsChart
              data={viewerTrends}
              loading={loading}
              onDayClick={(sessions, date) => {
                if (sessions.length === 1) {
                  // 當天只有一場直播，直接開啟小時分析
                  setSelectedStream(sessions[0]);
                  setIsHourlyModalOpen(true);
                } else {
                  // 當天有多場直播，顯示列表讓使用者選擇
                  setDaySessionsList(sessions);
                  setDaySessionsDate(date);
                  setIsDaySessionsOpen(true);
                }
              }}
            />
          </div>
        )}

        {/* 當天直播列表對話框 */}
        <DaySessionsDialog
          open={isDaySessionsOpen}
          onOpenChange={setIsDaySessionsOpen}
          date={daySessionsDate}
          sessions={daySessionsList}
          onSelectSession={(session: ViewerTrendPoint) => {
            setIsDaySessionsOpen(false);
            setSelectedStream(session);
            setIsHourlyModalOpen(true);
          }}
        />

        {/* 小時分析對話框 */}
        <StreamHourlyDialog
          open={isHourlyModalOpen}
          onOpenChange={setIsHourlyModalOpen}
          channelId={channelId || ""}
          date={selectedStream?.date || null}
          // 第 6 輪審查 BO N1：改以場次 id 查小時分佈
          sessionId={selectedStream?.sessionId || null}
          title={selectedStream?.title || null}
        />

        {/* 影片與剪輯列表 */}

        {channelId && <ChannelVideosSection channelId={channelId} />}
      </main>
    </div>
  );
}
