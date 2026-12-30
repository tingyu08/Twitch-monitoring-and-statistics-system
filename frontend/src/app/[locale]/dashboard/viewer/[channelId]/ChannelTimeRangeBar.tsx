import {
  TimeRangeSelector,
  type TimeRange,
  type CustomDateRange,
} from "@/features/viewer-dashboard/components/TimeRangeSelector";
import { claimPriorityAlertSlot } from "@/lib/alertSlot";

// 自 [channelId]/page.tsx 抽出，JSX 與文案不變。
export function ChannelTimeRangeBar({
  t,
  selectorResetKey,
  timeRange,
  customRange,
  shownTimeRange,
  shownCustomRange,
  shownDisplayDays,
  rangeError,
  loading,
  onRangeChange,
  onCustomRangeChange,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  selectorResetKey: number;
  timeRange: TimeRange;
  customRange: CustomDateRange | null;
  // 圖表目前顯示的範圍（載入中為上一個成功範圍），天數文字用它，
  // 不用選擇器剛選的新範圍，否則載入期間文字與圖表互相矛盾。
  shownTimeRange: TimeRange;
  shownCustomRange: CustomDateRange | null;
  shownDisplayDays: number;
  rangeError: string | null;
  loading: boolean;
  onRangeChange: (range: TimeRange) => void;
  onCustomRangeChange: (range: CustomDateRange) => void;
}) {
  return (
    <div className="mb-6 flex items-center justify-between flex-wrap gap-4">
      {/* 不再 key 重掛（遺失焦點還原 pending），改 resetKey prop 清選取 */}
      <TimeRangeSelector
        resetKey={selectorResetKey}
        currentRange={timeRange}
        customRange={customRange}
        onRangeChange={onRangeChange}
        onCustomRangeChange={onCustomRangeChange}
        disabled={loading}
      />

      <span className="text-sm theme-text-muted">
        {shownTimeRange === "custom" && shownCustomRange ? (
          <>{t("timeRange.customRange", { days: shownDisplayDays })}</>
        ) : (
          <>{t("timeRange.showingDays", { days: shownDisplayDays })}</>
        )}
      </span>

      {/* 本頁的每日統計與範圍篩選都以 UTC 日為界，必須標明，否則
          台灣凌晨的直播落在前一天會被當成錯誤 */}
      <p className="w-full text-xs theme-text-muted">{t("timeRange.utcNote")}</p>

      {/* 換範圍失敗的行內錯誤，頁面與選擇器保留。
          優先 claim——主動操作回饋不可被常駐 chunk 卡在槽位
          時間窗內吞掉；換範圍先清 rangeError 卸載釋放，同一範圍
          重複失敗可重播。 */}
      {rangeError && (
        <p ref={claimPriorityAlertSlot} className="w-full text-sm text-red-700 dark:text-red-200">
          {rangeError}
        </p>
      )}
    </div>
  );
}
