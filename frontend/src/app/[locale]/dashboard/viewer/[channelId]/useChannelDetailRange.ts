"use client";

import { useState, useEffect, useCallback } from "react";

import {
  getRangeDays,
  getCustomRangeDays,
  type TimeRange,
  type CustomDateRange,
} from "@/features/viewer-dashboard/components/TimeRangeSelector";
import { useChannelDetail } from "@/hooks/useViewer";
import { useRetainedQueryError } from "@/hooks/useRetainedQueryError";

// 計算當前顯示的天數（模組層純函式，不佔 hook 複雜度）。
function displayDaysFor(timeRange: TimeRange, customRange: CustomDateRange | null): number {
  if (timeRange === "custom" && customRange) {
    return getCustomRangeDays(customRange);
  }
  return getRangeDays(timeRange);
}

interface LastGoodRange {
  timeRange: TimeRange;
  customRange: CustomDateRange | null;
  channelId: string | undefined;
  result: NonNullable<ReturnType<typeof useChannelDetail>["data"]>;
}

// 圖表目前顯示的範圍：換範圍載入中（placeholder）與失敗退回那一幀，
// 畫面是上一個成功範圍的資料，標題與天數文字須跟著它，不能先寫
// 新範圍；載入完成或同範圍重抓時就是目前範圍。模組層純函式，
// 不佔 hook 複雜度（比照 displayDaysFor）。
function shownRangeFor({
  isPlaceholderData,
  revertingAfterError,
  lastGoodRange,
  channelId,
  timeRange,
  customRange,
}: {
  isPlaceholderData: boolean;
  revertingAfterError: boolean;
  lastGoodRange: LastGoodRange | null;
  channelId: string | undefined;
  timeRange: TimeRange;
  customRange: CustomDateRange | null;
}): { timeRange: TimeRange; customRange: CustomDateRange | null; displayDays: number } {
  const shown =
    (isPlaceholderData || revertingAfterError) &&
    lastGoodRange &&
    lastGoodRange.channelId === channelId
      ? lastGoodRange
      : { timeRange, customRange };
  return {
    timeRange: shown.timeRange,
    customRange: shown.customRange,
    displayDays: displayDaysFor(shown.timeRange, shown.customRange),
  };
}

// 模組層純函式算 hasData，不佔 hook 複雜度（比照 displayDaysFor）
function hasChannelStats(result: ReturnType<typeof useChannelDetail>["data"]): boolean {
  return !!result?.channelStats;
}

function hiddenSectionsFor(result: ReturnType<typeof useChannelDetail>["data"]): string[] {
  return result?.hiddenSections ?? [];
}

// 自 [channelId]/page.tsx 抽出。時間範圍狀態、頻道詳細
// query 與退回邏輯是一個迴圈（範圍決定 query key、錯誤決定退回），
// 同住一個 hook；effect 內容與依賴逐字搬移，順序不變。
export function useChannelDetailRange(
  t: (key: string, values?: Record<string, string | number | Date>) => string,
  channelId: string | undefined
) {
  const [timeRange, setTimeRange] = useState<TimeRange>("30");

  const [customRange, setCustomRange] = useState<CustomDateRange | null>(null);

  // 換範圍失敗時不要整頁錯誤（選擇器會跟著消失、無法切回）。
  // 記住上一個成功載入的範圍，失敗就退回去並在選擇器旁顯示錯誤；
  // 完全沒有成功過（首次載入失敗）才整頁錯誤。
  // 一併存 result 與 channelId——失敗退回那一幀要用上一個成功資料
  // 繼續渲染（見 revertingAfterError），不可整頁 spinner 卸載選擇器；
  // channelId 防跨頻道誤用別台資料（比照 useChannelDetail placeholder 防護）。
  const [lastGoodRange, setLastGoodRange] = useState<LastGoodRange | null>(null);
  const [rangeError, setRangeError] = useState<string | null>(null);
  // 退回時遞增 resetKey 清掉自訂日期選擇器內的舊選取與去重狀態，失敗的範圍
  // 可再重選（原 key 重掛會遺失焦點還原 pending，改 prop 傳遞）。
  const [selectorResetKey, setSelectorResetKey] = useState(0);

  const displayDays = displayDaysFor(timeRange, customRange);

  // 優化：使用 React Query 管理頻道詳細資料，自動處理快取、去重和 race condition
  const {
    data: result,
    isLoading,
    isPlaceholderData,
    error: queryError,
  } = useChannelDetail(channelId || "", displayDays, timeRange === "custom" ? customRange : null);

  // 切換範圍時沿用舊資料（placeholder），只在完全沒有資料時才整頁
  // spinner；新範圍載入中改由選擇器 disabled 與圖表 loading 表示。
  // 換範圍失敗那一幀 placeholder 失效、result 變 undefined，舊寫法
  // showSpinner 早退整頁 spinner，先卸載選擇器子樹（pendingRestore 遺失、
  // 焦點落 body）才跑退回 effect。改該幀續顯 lastGood 資料不卸載；
  // loading 含 reverting，選擇器維持鎖定到退回完成、不提早解鎖還原。
  const revertingAfterError =
    !!queryError &&
    !!lastGoodRange &&
    lastGoodRange.channelId === channelId &&
    !result?.channelStats;
  const shown = revertingAfterError ? lastGoodRange.result : result;
  const loading = isLoading || isPlaceholderData || revertingAfterError;
  const shownRange = shownRangeFor({
    isPlaceholderData,
    revertingAfterError,
    lastGoodRange,
    channelId,
    timeRange,
    customRange,
  });

  // 解構資料（reverting 幀取 lastGood，其餘取當前 result）
  const stats = shown?.channelStats || null;
  const messageStats = shown?.messageStats || null;
  const gameStats = shown?.gameStats || null;
  const viewerTrends = shown?.viewerTrends || null;
  const hiddenSections = hiddenSectionsFor(shown);

  // 目前範圍成功載入（非 placeholder、無錯誤）就記下來
  useEffect(() => {
    // 讀原始 result（非 shown 衍生的 stats），reverting 幀不誤記
    if (result?.channelStats && !isPlaceholderData && !queryError) {
      // 不可在此清 rangeError，退回成功範圍的 render 會立刻清掉
      // 剛顯示的載入失敗訊息；只在使用者換範圍時清（handleRangeChange）
      setLastGoodRange((prev) =>
        prev &&
        prev.timeRange === timeRange &&
        prev.customRange === customRange &&
        prev.channelId === channelId &&
        prev.result === result
          ? prev
          : { timeRange, customRange, channelId, result }
      );
    }
  }, [result, isPlaceholderData, queryError, timeRange, customRange, channelId]);

  // 載入失敗且有可退回的範圍 → 退回並顯示行內錯誤。
  // 背景重抓失敗但已有資料（非 placeholder）不退回、不整頁錯誤。
  useEffect(() => {
    if (!queryError || !lastGoodRange) return;
    // 與 revertingAfterError 同一判準（背景重抓失敗 result 仍有
    // channelStats，不退回）；channelId 不符也不退回別台的範圍
    if (!revertingAfterError) return;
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

  const pageError = useRetainedQueryError(queryError, hasChannelStats(result), channelId);

  // reverting 幀已續顯 lastGood 資料（上方 shown），不再 spinner；
  // spinner 只剩首次載入（無任何資料）一途。已有保留的整頁
  // 錯誤時輪詢重抓不翻 spinner（見 useRetainedQueryError）。
  const showSpinner = isLoading && !result && !pageError;

  return {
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
    displayDays,
    shownRange,
    selectorResetKey,
    rangeError,
    handleRangeChange,
    handleCustomRangeChange,
  };
}
