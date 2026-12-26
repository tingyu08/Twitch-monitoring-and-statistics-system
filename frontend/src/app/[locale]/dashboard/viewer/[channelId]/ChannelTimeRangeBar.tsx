import {
  TimeRangeSelector,
  type TimeRange,
  type CustomDateRange,
} from "@/features/viewer-dashboard/components/TimeRangeSelector";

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

      {/* 第 6 輪審查 CD：換範圍失敗的行內錯誤，頁面與選擇器保留 */}
      {rangeError && (
        <p role="alert" className="w-full text-sm text-red-700 dark:text-red-200">
          {rangeError}
        </p>
      )}
    </div>
  );
}
