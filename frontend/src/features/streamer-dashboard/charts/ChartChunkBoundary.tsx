"use client";

// 第 6 輪審查 ABX：dynamic 圖表的局部錯誤卡與包裝 HOC。不放
// ChartStates.tsx：streamer 測試以明列 export 的 factory mock 該檔，
// 新 export 會是 undefined；且 ChartStates 無 "use client"。
// 文案只用既有 key（messages/*.json 本批平行批次在動，不加新 key）：
// states.errorTitle + error.retry（「重新整理」，實際行為就是整頁
// reload，標示要誠實，不用 states.retry「重試」）。
import { useCallback, useState, type ComponentType } from "react";
import { useTranslations } from "next-intl";

import { SectionErrorBoundary } from "@/components/SectionErrorBoundary";
import { reloadPage } from "@/lib/reload-page";
import { claimAlertSlot } from "@/lib/alertSlot";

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
      <p className="flex items-center gap-2 text-base font-medium text-red-700 dark:text-red-200">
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
 *
 * ACF resetSignal：不屬於圖表 prop 的外部恢復訊號（如 revenue
 * 同步完成 epoch），不透傳給圖表、併入 resetKeys 尾端。resetKeys
 * 永遠是固定長度陣列（未傳 resetProps/resetSignal 時為
 * [undefined]），boundary 的長度檢查才不會擋下之後的變化。
 *
 * ACF 錯誤卡移到 boundary 外：卡在 fallback 內時，reset 後子樹
 * 再 throw，React 刪光 boundary 子樹重建，卡 DOM 重掛、role=alert
 * 每輪資料更新（channel 頁 60 秒輪詢）重播、焦點掉到 body（實測）。
 * 改由 HOC failed state 持有卡片、boundary fallback=null，經
 * onError/onRecover 同步：同步再 throw 不觸發 onRecover，卡 DOM
 * 與焦點不動。延遲 throw（reset 先 commit 健康收卡、之後才
 * throw）會重掛新卡重播，ACK 查證結論不做寬限：
 * - 可達的延遲路徑是自抓資料面板（revenue 三面板換 days/同步
 *   後先 spinner、回應到達才 throw）：使用者觸發，重播是正確
 *   回饋，焦點在 select/同步鈕不在卡上，且等的是網路（逾時
 *   30 秒），數百毫秒寬限蓋不住。ACO 後 bits/subs 已知壞形狀
 *   （數字/缺失 date 等）先在 revenue.ts 守衛擋下、變 API 錯誤
 *   UI，延遲 throw 只剩守衛未預見形狀與 overview 巢狀欄位；
 *   重播語意不變（真路徑測試見 revenue 頁 delayed-replay）。
 * - 輪詢頁 prop 傳入的圖，延遲 throw 曾有一條真路徑：
 *   dailyBreakdown 非陣列放行守衛、recharts 尺寸到達後才
 *   throw（ACK 探針實測），已在 isChannelDetailResponse 守衛
 *   擋下。其餘壞形狀（[null]/[{}]/型別錯值）探針實測 recharts
 *   不 throw（僅 MessageTrend 一張的結論）。
 * - 自訂 formatter 的安全前提：ViewerTrends tickFormatter
 *   裸 value.slice(5) 靠 aggregateByDay 保證 date 是字串；
 *   Bits/Subs 裸 slice 靠 revenue.ts 守衛 date 必填 string；
 *   MessageTrend 靠 formatMonthDay 型別檢查。改動這些前提、
 *   在輪詢頁新增自抓資料的圖或自訂 formatter/content 元件時，
 *   須重估延遲重播。
 */
export function withChartBoundary<P extends object>(
  Chart: ComponentType<P>,
  section: string,
  className: string,
  resetProps?: readonly (keyof P)[]
): ComponentType<P & { resetSignal?: unknown }> {
  function ChartWithBoundary(props: P & { resetSignal?: unknown }) {
    const [failed, setFailed] = useState(false);
    const handleError = useCallback(() => setFailed(true), []);
    const handleRecover = useCallback(() => setFailed(false), []);
    const { resetSignal, ...chartProps } = props;
    return (
      <>
        {failed && <ChartChunkErrorCard className={className} />}
        <SectionErrorBoundary
          section={section}
          resetKeys={[...(resetProps?.map((key) => props[key]) ?? []), resetSignal]}
          fallback={null}
          onError={handleError}
          onRecover={handleRecover}
        >
          <Chart {...(chartProps as P)} />
        </SectionErrorBoundary>
      </>
    );
  }
  ChartWithBoundary.displayName = `withChartBoundary(${section})`;
  return ChartWithBoundary;
}
