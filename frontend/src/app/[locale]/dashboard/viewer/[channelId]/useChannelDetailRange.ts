"use client";

import { useState, useEffect, useCallback } from "react";

import {
  getRangeDays,
  getCustomRangeDays,
  type TimeRange,
  type CustomDateRange,
} from "@/features/viewer-dashboard/components/TimeRangeSelector";
import { useChannelDetail } from "@/hooks/useViewer";

// 第 6 輪審查 AAE：計算當前顯示的天數（模組層純函式，不佔 hook 複雜度）。
function displayDaysFor(timeRange: TimeRange, customRange: CustomDateRange | null): number {
  if (timeRange === "custom" && customRange) {
    return getCustomRangeDays(customRange);
  }
  return getRangeDays(timeRange);
}

// 第 6 輪審查 AAE：自 [channelId]/page.tsx 抽出。時間範圍狀態、頻道詳細
// query 與 CD 退回邏輯是一個迴圈（範圍決定 query key、錯誤決定退回），
// 同住一個 hook；effect 內容與依賴逐字搬移，順序不變。
export function useChannelDetailRange(
  t: (key: string, values?: Record<string, string | number | Date>) => string,
  channelId: string | undefined
) {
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

  const displayDays = displayDaysFor(timeRange, customRange);

  // P1 優化：使用 React Query 管理頻道詳細資料，自動處理快取、去重和 race condition
  const {
    data: result,
    isLoading,
    isPlaceholderData,
    error: queryError,
  } = useChannelDetail(channelId || "", displayDays, timeRange === "custom" ? customRange : null);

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
  const showSpinner = (isLoading && !result) || revertingAfterError;

  return {
    stats,
    messageStats,
    gameStats,
    viewerTrends,
    loading,
    showSpinner,
    queryError,
    timeRange,
    customRange,
    displayDays,
    selectorResetKey,
    rangeError,
    handleRangeChange,
    handleCustomRangeChange,
  };
}
