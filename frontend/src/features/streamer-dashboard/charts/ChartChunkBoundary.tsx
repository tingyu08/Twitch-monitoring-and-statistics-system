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
 * ACB：錯誤卡 role="alert" 播報槽位。共用 chunk（如 recharts）
 * 失敗或同一支 BFF 回應壞資料時，同頁多張錯誤卡同時掛載、文案
 * 相同不含圖名，每張都 alert 會讓 SR 重複播報 N 次（ABQ 的
 * loading fallback 不帶 role=status 也是同一理由）。全頁只讓
 * 第一張掛載的卡播報，其餘不帶 role（仍在 a11y tree、按鈕可
 * 聚焦）；持有者卸載後釋放，已掛載的其餘卡不升級重播。
 *
 * claim 放在 ref callback（commit 期）而非 render 期 useState
 * initializer：render 出錯時 React 會丟棄第一次 render 結果再
 * 重做，initializer 已佔的槽位沒有 cleanup 釋放，會變成所有卡
 * 都不播報；切換分頁時新卡也會在舊卡釋放前搶槽位。ref callback
 * 在 commit 執行、舊卡釋放早於新卡掛上，且 role 與 DOM 插入在
 * 同一個 task 完成，播報可靠。
 */
let alertSlotHolder: HTMLDivElement | null = null;

function claimAlertSlot(el: HTMLDivElement): () => void {
  if (alertSlotHolder === null) {
    alertSlotHolder = el;
    el.setAttribute("role", "alert");
  }
  return () => {
    if (alertSlotHolder === el) {
      alertSlotHolder = null;
    }
  };
}

/**
 * chunk/render 失敗時的局部錯誤卡。className 須與該處 dynamic
 * loading fallback 完全一致（高度+卡片外觀），失敗時不跳動。
 * 緊湊版面（標題列+按鈕約 76px）讓 revenue 的 h-32 也放得下。
 * announce=false 用於 dialog 內：DialogPanel 的 ariaLabel 已是
 * 同一句文案、焦點移入時會讀到，再 alert 是重複播報。
 */
export function ChartChunkErrorCard({
  className = "",
  announce = true,
}: {
  className?: string;
  announce?: boolean;
}) {
  const t = useTranslations();
  return (
    <div
      ref={announce ? claimAlertSlot : undefined}
      className={`flex flex-col items-center justify-center gap-3 px-4 text-center ${className}`}
    >
      <p className="flex items-center gap-2 text-base font-medium text-red-700 dark:text-red-400">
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
 *
 * ACB resetProps：明列哪些 prop 變化時值得從 render 錯誤自動恢復
 * （新資料到達，見 SectionErrorBoundary resetKeys）。只列 prop 名稱
 * 而非值：打錯字編譯就失敗，也無法傳入每次 render 新產生的物件
 * （如 channel 頁衍生的 chartData 陣列）造成父層每 render 重試。
 * 只列身分穩定的資料 prop（query data/range/days）；chunk 錯誤
 * 不自動恢復、維持錯誤卡等整頁 reload。
 */
export function withChartBoundary<P extends object>(
  Chart: ComponentType<P>,
  section: string,
  className: string,
  resetProps?: readonly (keyof P)[]
): ComponentType<P> {
  function ChartWithBoundary(props: P) {
    return (
      <SectionErrorBoundary
        section={section}
        resetKeys={resetProps?.map((key) => props[key])}
        fallback={<ChartChunkErrorCard className={className} />}
      >
        <Chart {...props} />
      </SectionErrorBoundary>
    );
  }
  ChartWithBoundary.displayName = `withChartBoundary(${section})`;
  return ChartWithBoundary;
}
