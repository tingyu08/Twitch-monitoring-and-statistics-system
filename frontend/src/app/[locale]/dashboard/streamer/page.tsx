"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";

import { StreamSummaryCards } from "@/features/streamer-dashboard/components/StreamSummaryCards";
import { DisplayPreferences } from "@/features/streamer-dashboard/components/DisplayPreferences";
import {
  useTimeSeriesData,
  useHeatmapData,
  useSubscriptionTrendData,
  type ChartRange,
  type ChartGranularity,
} from "@/features/streamer-dashboard/hooks/useChartData";
import { useUiPreferences } from "@/features/streamer-dashboard/hooks/useUiPreferences";
import { DashboardHeader } from "@/components";
import { QuickActionsPanel } from "@/features/streamer-dashboard/components/QuickActionsPanel";
import { SectionErrorBoundary } from "@/components/SectionErrorBoundary";
import { ChunkErrorDialog } from "@/components/ChunkErrorDialog";
// 直接從 ChartStates 引入（不含 recharts），勿經 charts barrel
import { ChartLoading } from "@/features/streamer-dashboard/charts/ChartStates";
import { withChartBoundary } from "@/features/streamer-dashboard/charts/ChartChunkBoundary";
import { claimAlertSlot } from "@/lib/alertSlot";

import { useStreamerAuthGate } from "./useStreamerAuthGate";
import { useStreamerBootstrap } from "./useStreamerBootstrap";
import { StreamerProfileHeader } from "./StreamerProfileHeader";
import { StreamerAccountCard } from "./StreamerAccountCard";
import { ScopeUpgradeBanner } from "./ScopeUpgradeBanner";
import {
  StreamerHeatmapSection,
  StreamerSubscriptionSection,
  StreamerTimeSeriesSection,
} from "./StreamerChartSections";

// withChartBoundary 包局部 error boundary，錯誤卡同 fallback 高 300
const GameStatsChart = withChartBoundary(
  dynamic(
    () =>
      import("@/features/streamer-dashboard/charts/GameStatsChart").then(
        (mod) => mod.GameStatsChart
      ),
    // 此處未傳 data，chunk 到達後首次 render 是元件內部
    // ChartLoading（300），fallback 對齊 300 而非最終卡片高 352；
    // 最終高由下方外層 min-h 預留，避免 300→352 推動下方帳號卡。
    { ssr: false, loading: () => <ChartLoading /> }
  ),
  "streamer-game-stats",
  "h-[300px]",
  ["range"]
);

// 遊戲分類圖比照其他區塊受顯示偏好控制（原無開關，
// visibleCount=0 顯示「所有圖表都被隱藏」時它仍在畫面上）。
function GameStatsSection({ show, range }: { show: boolean; range: ChartRange }) {
  if (!show) return null;
  return (
    <div className="mb-8 min-h-[352px]" data-testid="game-stats-section">
      <GameStatsChart range={range} />
    </div>
  );
}

// 設定編輯器只在點「管理設定」後才需要，懶載入移出 first-load；
// 首次開啟才掛載、之後保持掛載（關閉動畫與內部狀態行為不變）。
// loading 須可見，否則慢網路下點了沒反應；chunk 失敗由局部
// boundary 接住，不冒泡整頁。
const StreamSettingsEditor = dynamic(
  () =>
    import("@/features/streamer-dashboard/components/StreamSettingsEditor").then(
      (mod) => mod.StreamSettingsEditor
    ),
  {
    ssr: false,
    loading: () => (
      <div
        role="status"
        aria-label="loading"
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
      >
        <div className="h-10 w-10 animate-spin rounded-full border-4 border-purple-200 border-t-purple-600" />
      </div>
    ),
  }
);

export default function StreamerDashboard() {
  const t = useTranslations("streamer");
  const tCommon = useTranslations("common");
  const tRoot = useTranslations();
  const { preferences, togglePreference, isLoaded, visibleCount } = useUiPreferences();
  const { user, loading, error, logout, authUnknown } = useStreamerAuthGate(t);
  // gate 轉錯誤（登出/身分不符）後 user 刻意不清（alert
  // 判斷），但 bootstrap 與圖表 query 要停抓，比照 revenue/videos
  // 內容卸載；alert 判斷與 profile header 續用原 user。
  const activeUser = error ? null : user;
  const bootstrapLoaded = useStreamerBootstrap(activeUser);

  const [chartRange, setChartRange] = useState<ChartRange>("30d");
  const [granularity, setGranularity] = useState<ChartGranularity>("day");

  // 實況設定編輯器的開關與掛載狀態
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [settingsMounted, setSettingsMounted] = useState(false);

  const canFetch = !!activeUser && bootstrapLoaded;

  const timeSeries = useTimeSeriesData(chartRange, granularity, canFetch);
  const heatmap = useHeatmapData(chartRange, canFetch);
  const subscriptionTrend = useSubscriptionTrendData(chartRange, canFetch);

  // useUiPreferences 必回非 null preferences 與數字 visibleCount，
  // 原 useMemo fallback 永遠走不到，已移除直接用 hook 回傳值
  if (loading) {
    return (
      // 補 main 地標（原 div，版面不變）
      <main className="min-h-screen flex items-center justify-center">
        {/* authUnknown 比照 wrapper/settings/footprint 顯示重試
            文案，不用無字 spinner 掛到後端恢復 */}
        {authUnknown ? (
          <div className="animate-pulse theme-text-secondary">{tCommon("authUnknownRetry")}</div>
        ) : (
          <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-purple-600 dark:border-purple-400"></div>
        )}
      </main>
    );
  }

  if (error) {
    return (
      <main className="min-h-screen flex flex-col items-center justify-center p-4">
        {/* 整頁錯誤播報走 alert 槽位（一般 claim），role 放
            內層 div 不蓋 main 地標，key 防與 spinner div 沿用節點。
            只在 !user（從未取得實況主身分）時 claim：主動登出後
            gate 的 user 不清空、error 會短暫出現到跳轉為止，不可
            誤播載入失敗。 */}
        <div
          key="streamer-page-error"
          ref={!user ? claimAlertSlot : undefined}
          className="flex flex-col items-center"
        >
          <p className="text-red-700 dark:text-red-300 mb-4 text-xl">{t("dashboardLoadFailed")}</p>
          <p className="text-purple-700 dark:text-purple-200 mb-4">{error}</p>
          <p className="text-purple-700 dark:text-purple-300 text-sm">
            {t("dashboardReturningHome")}
          </p>
        </div>
      </main>
    );
  }

  if (!isLoaded) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-purple-600 dark:border-purple-400"></div>
      </main>
    );
  }

  return (
    <div className="min-h-screen" data-testid="dashboard-container" data-loaded="true">
      {/* Header Bar */}
      <DashboardHeader variant="streamer" />

      {/* 內容區改 main 地標；DashboardHeader 留在 main 外成 banner、modal 亦在外 */}
      <main className="max-w-7xl mx-auto px-4 py-4 sm:py-6 md:py-8">
        <StreamerProfileHeader t={t} user={user} onLogout={logout} />
        <ScopeUpgradeBanner grantedScopes={user?.grantedScopes} />

        <div className="mb-6 flex justify-end">
          <DisplayPreferences preferences={preferences} onToggle={togglePreference} />
        </div>

        {/* 開台統計總覽 */}
        {preferences.showSummaryCards && (
          <div className="mb-8" data-testid="summary-section">
            <StreamSummaryCards
              enabled={canFetch}
              selectedRange={chartRange}
              onRangeChange={setChartRange}
            />
          </div>
        )}

        {/* 時間與頻率圖表 */}
        {preferences.showTimeSeriesChart && (
          <StreamerTimeSeriesSection
            t={t}
            chartRange={chartRange}
            granularity={granularity}
            onGranularityChange={setGranularity}
            bootstrapLoaded={bootstrapLoaded}
            timeSeries={timeSeries}
          />
        )}

        {/* 熱力圖 */}
        {preferences.showHeatmapChart && (
          <StreamerHeatmapSection
            t={t}
            chartRange={chartRange}
            bootstrapLoaded={bootstrapLoaded}
            heatmap={heatmap}
          />
        )}

        {/* 訂閱趨勢 */}
        {preferences.showSubscriptionChart && (
          <StreamerSubscriptionSection
            t={t}
            chartRange={chartRange}
            bootstrapLoaded={bootstrapLoaded}
            subscriptionTrend={subscriptionTrend}
          />
        )}

        {/* Category Performance */}
        {/* min-h 預留最終卡片高（p-6+標題 mb-6+圖 250+邊框 2=352），
            載入中（300）到完成不推動下方內容；error/empty 亦 300 留白 52 */}
        <GameStatsSection show={preferences.showGameStatsChart} range={chartRange} />

        {visibleCount === 0 && (
          <div className="mb-8 p-6 rounded-2xl border border-dashed border-purple-300 dark:border-white/20 bg-white/40 dark:bg-white/5 text-center text-purple-700 dark:text-purple-200">
            {t("allHidden")}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <StreamerAccountCard t={t} user={user} />

          {/* Quick Actions Panel */}
          <div className="h-full">
            <QuickActionsPanel
              onManageSettings={() => {
                setSettingsMounted(true);
                setIsSettingsOpen(true);
              }}
            />
          </div>
        </div>
      </main>

      {/* Stream Settings Editor：首次開啟才掛載懶載入 chunk。
          chunk 失敗顯示錯誤對話框（重新整理/關閉），不可 fallback
          null 讓點「管理設定」沒反應；fallback 綁 isSettingsOpen，
          boundary 不卸載時關閉後遮罩才會真的消失。resetKeys 讓
          一般 render 錯誤關掉重開可恢復，chunk 錯誤維持到 reload。 */}
      {settingsMounted && (
        <SectionErrorBoundary
          section="streamer-settings-editor"
          resetKeys={[isSettingsOpen]}
          fallback={
            isSettingsOpen ? (
              <ChunkErrorDialog
                title={tRoot("error.title")}
                onClose={() => setIsSettingsOpen(false)}
              />
            ) : null
          }
        >
          <StreamSettingsEditor isOpen={isSettingsOpen} onClose={() => setIsSettingsOpen(false)} />
        </SectionErrorBoundary>
      )}
    </div>
  );
}
