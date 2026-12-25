"use client";

// 第 6 輪審查 ABX：dynamic 圖表的局部錯誤卡與包裝 HOC。不放
// ChartStates.tsx：streamer 測試以明列 export 的 factory mock 該檔，
// 新 export 會是 undefined；且 ChartStates 無 "use client"。
// 文案只用既有 key（messages/*.json 本批平行批次在動，不加新 key）：
// states.errorTitle + error.retry（「重新整理」，實際行為就是整頁
// reload，標示要誠實，不用 states.retry「重試」）。
import type { ComponentType } from "react";
import { useTranslations } from "next-intl";

import { SectionErrorBoundary } from "@/components/SectionErrorBoundary";
import { reloadPage } from "@/lib/reload-page";

/**
 * chunk/render 失敗時的局部錯誤卡。className 須與該處 dynamic
 * loading fallback 完全一致（高度+卡片外觀），失敗時不跳動。
 * 緊湊版面（標題列+按鈕約 76px）讓 revenue 的 h-32 也放得下。
 */
export function ChartChunkErrorCard({ className = "" }: { className?: string }) {
  const t = useTranslations();
  return (
    <div
      role="alert"
      className={`flex flex-col items-center justify-center gap-3 px-4 text-center ${className}`}
    >
      <p className="flex items-center gap-2 text-base font-medium text-red-400">
        <span aria-hidden="true">⚠️</span>
        {t("streamer.charts.states.errorTitle")}
      </p>
      <button
        type="button"
        onClick={reloadPage}
        className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-sm transition-colors"
      >
        {t("error.retry")}
      </button>
    </div>
  );
}

/**
 * 在 dynamic 定義處包裝：withChartBoundary(dynamic(...), section, className)。
 * 兩個高度（loading fallback 與錯誤卡）寫在同一處不易走鐘，JSX 不用動；
 * import() 仍寫在 dynamic() 內，ABQ 的 eslint loading 守門照樣有效。
 * 每個 dynamic 各包各的 boundary，錯誤狀態不跨圖/跨分頁殘留。
 */
export function withChartBoundary<P extends object>(
  Chart: ComponentType<P>,
  section: string,
  className: string
): ComponentType<P> {
  function ChartWithBoundary(props: P) {
    return (
      <SectionErrorBoundary
        section={section}
        fallback={<ChartChunkErrorCard className={className} />}
      >
        <Chart {...props} />
      </SectionErrorBoundary>
    );
  }
  ChartWithBoundary.displayName = `withChartBoundary(${section})`;
  return ChartWithBoundary;
}
