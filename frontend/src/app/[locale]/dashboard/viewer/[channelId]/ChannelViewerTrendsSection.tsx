"use client";

import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";

import { DaySessionsDialog } from "@/features/viewer-dashboard/components/DaySessionsDialog";
import { SectionErrorBoundary } from "@/components/SectionErrorBoundary";
import { ChunkErrorDialog } from "@/components/ChunkErrorDialog";
// 直接從 ChartStates 引入（不含 recharts），勿經 charts barrel
import { ChartLoading } from "@/features/streamer-dashboard/charts/ChartStates";
import { withChartBoundary } from "@/features/streamer-dashboard/charts/ChartChunkBoundary";
import type { ViewerTrendPoint } from "@/lib/api/viewer";

import type { StreamDialogs } from "./useStreamDialogs";

// 圖表/對話框含 recharts 等重元件，dynamic 懶載入（AAE 自 page.tsx 隨區塊搬移）。
// 局部 error boundary，錯誤卡同 fallback 的 theme-card 422
const ViewerTrendsChart = withChartBoundary(
  dynamic(
    () =>
      import("@/features/viewer-dashboard/components/ViewerTrendsChart").then(
        (mod) => mod.ViewerTrendsChart
      ),
    // theme-card p-6+標題 mb-4+圖 300+mt-3 footer+邊框 2 = 422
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
  // closed 時回 null、open 才 fixed overlay，in-flow fallback
  // 會在頁面出現假佔位框；明寫 null 鎖意圖（行為與未給 loading 相同）
  { ssr: false, loading: () => null }
);

// 自 [channelId]/page.tsx 抽出，JSX 與文案不變。本元件不持有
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
      {/* null=查詢失敗顯示提示；[]=圖表自有空狀態。 */}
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

      {/* 小時分析對話框（局部 boundary；closed 時 fallback null
          不打擾，使用者真的開 dialog 時才顯示錯誤對話框） */}
      {/* key 隨場次換 boundary，一場壞資料 render throw 不會
          讓之後每一場都卡錯誤對話框到整頁 reload */}
      <SectionErrorBoundary
        key={dialogs.selectedStream?.sessionId ?? dialogs.selectedStream?.date ?? "none"}
        section="stream-hourly-dialog"
        fallback={
          dialogs.isHourlyModalOpen ? (
            <ChunkErrorDialog
              title={t("streamer.charts.states.errorTitle")}
              onClose={() => dialogs.setIsHourlyModalOpen(false)}
            />
          ) : null
        }
      >
        <StreamHourlyDialog
          open={dialogs.isHourlyModalOpen}
          onOpenChange={dialogs.setIsHourlyModalOpen}
          channelId={channelId || ""}
          date={dialogs.selectedStream?.date || null}
          // 改以場次 id 查小時分佈
          sessionId={dialogs.selectedStream?.sessionId || null}
          title={dialogs.selectedStream?.title || null}
        />
      </SectionErrorBoundary>
    </>
  );
}
