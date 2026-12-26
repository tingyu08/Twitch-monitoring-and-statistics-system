import {
  TimeRangeSelector,
  type TimeRange,
  type CustomDateRange,
} from "@/features/viewer-dashboard/components/TimeRangeSelector";
import { claimPriorityAlertSlot } from "@/features/streamer-dashboard/charts/alertSlot";

// 第 6 輪審查 AAE：自 [channelId]/page.tsx 抽出，JSX 與文案不變。
export function ChannelTimeRangeBar({
  t,
  selectorResetKey,
  timeRange,
  customRange,
  displayDays,
  rangeError,
  loading,
  onRangeChange,
  onCustomRangeChange,
}: {
  t: (key: string, values?: Record<string, string | number | Date>) => string;
  selectorResetKey: number;
  timeRange: TimeRange;
  customRange: CustomDateRange | null;
  displayDays: number;
  rangeError: string | null;
  loading: boolean;
  onRangeChange: (range: TimeRange) => void;
  onCustomRangeChange: (range: CustomDateRange) => void;
}) {
  return (
    <div className="mb-6 flex items-center justify-between flex-wrap gap-4">
      {/* ACA：不再 key 重掛（遺失焦點還原 pending），改 resetKey prop 清選取 */}
      <TimeRangeSelector
        resetKey={selectorResetKey}
        currentRange={timeRange}
        customRange={customRange}
        onRangeChange={onRangeChange}
        onCustomRangeChange={onCustomRangeChange}
        disabled={loading}
      />

      <span className="text-sm theme-text-muted">
        {timeRange === "custom" && customRange ? (
          <>{t("timeRange.customRange", { days: displayDays })}</>
        ) : (
          <>{t("timeRange.showingDays", { days: displayDays })}</>
        )}
      </span>

      {/* 第 6 輪審查 CD：換範圍失敗的行內錯誤，頁面與選擇器保留。
          ACN：優先 claim——主動操作回饋不可被常駐 chunk 卡在槽位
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
