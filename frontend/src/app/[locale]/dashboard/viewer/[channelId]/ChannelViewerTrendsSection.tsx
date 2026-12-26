"use client";

import { useRef } from "react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import { X } from "lucide-react";

import { DaySessionsDialog } from "@/features/viewer-dashboard/components/DaySessionsDialog";
import { DialogPanel } from "@/components/ui/DialogPanel";
import { SectionErrorBoundary } from "@/components/SectionErrorBoundary";
// ABQ：直接從 ChartStates 引入（不含 recharts），勿經 charts barrel
import { ChartLoading } from "@/features/streamer-dashboard/charts/ChartStates";
import {
  ChartChunkErrorCard,
  withChartBoundary,
} from "@/features/streamer-dashboard/charts/ChartChunkBoundary";
import type { ViewerTrendPoint } from "@/lib/api/viewer";

import type { StreamDialogs } from "./useStreamDialogs";

// 圖表/對話框含 recharts 等重元件，dynamic 懶載入（AAE 自 page.tsx 隨區塊搬移）。
// ABX：局部 error boundary，錯誤卡同 fallback 的 theme-card 422
const ViewerTrendsChart = withChartBoundary(
  dynamic(
    () =>
      import("@/features/viewer-dashboard/components/ViewerTrendsChart").then(
        (mod) => mod.ViewerTrendsChart
      ),
    // ABQ：theme-card p-6+標題 mb-4+圖 300+mt-3 footer+邊框 2 = 422
    { ssr: false, loading: () => <ChartLoading className="theme-card h-[422px]" /> }
  ),
  "viewer-trends",
  "theme-card h-[422px]",
  ["data"]
);
const StreamHourlyDialog = dynamic(
  () =>
    import("@/features/viewer-dashboard/components/StreamHourlyDialog").then(
      (mod) => mod.StreamHourlyDialog
    ),
  // ABQ：closed 時回 null、open 才 fixed overlay，in-flow fallback
  // 會在頁面出現假佔位框；明寫 null 鎖意圖（行為與未給 loading 相同）
  { ssr: false, loading: () => null }
);

// ABX：StreamHourlyDialog chunk 載入失敗時的錯誤對話框。dialog 無條件
// 掛載、closed 也會載 chunk，失敗原本整頁掛；改局部 boundary 接住，
// closed 時 fallback null 不打擾，使用者真的開 dialog 時才顯示此卡
// （fallback 以 ReactNode 傳入、隨 open 變化 re-render）。比照
// DaySessionsDialog 的 overlay + DialogPanel（Esc/focus trap/焦點歸還），
// 可關閉、可點背景關閉，不把使用者困在錯誤卡。
function StreamHourlyDialogError({ onClose }: { onClose: () => void }) {
  const t = useTranslations();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 animate-in fade-in duration-200"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <DialogPanel
        ariaLabel={t("streamer.charts.states.errorTitle")}
        onClose={onClose}
        initialFocusRef={closeButtonRef}
        className="relative w-full max-w-lg bg-white dark:bg-[#1a1b26] rounded-2xl shadow-2xl p-6 border border-gray-200 dark:border-gray-800 animate-in zoom-in-95 duration-200"
      >
        <button
          ref={closeButtonRef}
          aria-label={t("common.close")}
          onClick={onClose}
          className="absolute right-4 top-4 p-2 rounded-full hover:bg-gray-100 dark:hover:bg-white/10 transition-colors"
        >
          <X className="w-5 h-5 text-gray-500" />
        </button>
        <ChartChunkErrorCard className="py-6" announce={false} />
      </DialogPanel>
    </div>
  );
}

// 第 6 輪審查 AAE：自 [channelId]/page.tsx 抽出，JSX 與文案不變。本元件不持有
// 狀態（對話框狀態在頁面的 useStreamDialogs，早退卸載子樹也不會關掉）；
// 對話框無條件掛載，viewerTrends 為 null（部分失敗/輪詢）時只不渲染圖表。
export function ChannelViewerTrendsSection({
  viewerTrends,
  loading,
  channelId,
  dialogs,
}: {
  viewerTrends: ViewerTrendPoint[] | null;
  loading: boolean;
  channelId: string | undefined;
  dialogs: StreamDialogs;
}) {
  const t = useTranslations();
  return (
    <>
      {/* AES（#66）：null=查詢失敗顯示提示；[]=圖表自有空狀態。 */}
      {!viewerTrends && (
        <div className="mb-8">
          <p className="theme-card p-6 text-sm theme-text-secondary">
            {t("stats.sectionUnavailable")}
          </p>
        </div>
      )}
      {viewerTrends && (
        <div className="mb-8">
          <ViewerTrendsChart
            data={viewerTrends}
            loading={loading}
            onDayClick={dialogs.handleDayClick}
          />
        </div>
      )}

      {/* 當天直播列表對話框 */}
      <DaySessionsDialog
        open={dialogs.isDaySessionsOpen}
        onOpenChange={dialogs.setIsDaySessionsOpen}
        date={dialogs.daySessionsDate}
        sessions={dialogs.daySessionsList}
        onSelectSession={dialogs.handleSelectSession}
      />

      {/* 小時分析對話框（ABX：局部 boundary，見 StreamHourlyDialogError） */}
      {/* ACB：key 隨場次換 boundary，一場壞資料 render throw 不會
          讓之後每一場都卡錯誤對話框到整頁 reload */}
      <SectionErrorBoundary
        key={dialogs.selectedStream?.sessionId ?? dialogs.selectedStream?.date ?? "none"}
        section="stream-hourly-dialog"
        fallback={
          dialogs.isHourlyModalOpen ? (
            <StreamHourlyDialogError onClose={() => dialogs.setIsHourlyModalOpen(false)} />
          ) : null
        }
      >
        <StreamHourlyDialog
          open={dialogs.isHourlyModalOpen}
          onOpenChange={dialogs.setIsHourlyModalOpen}
          channelId={channelId || ""}
          date={dialogs.selectedStream?.date || null}
          // 第 6 輪審查 BO N1：改以場次 id 查小時分佈
          sessionId={dialogs.selectedStream?.sessionId || null}
          title={dialogs.selectedStream?.title || null}
        />
      </SectionErrorBoundary>
    </>
  );
}
