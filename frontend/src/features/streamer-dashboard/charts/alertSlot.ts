// 第 6 輪審查 ACB/ACF：圖表錯誤卡 role="alert" 播報槽位，
// ChartChunkErrorCard（chunk/render 失敗）與 ChartError（API 資料
// 失敗）共用。同一波故障（共用 chunk 失敗、同一支 BFF 壞資料、
// 多支 API 同時失敗）同頁多張錯誤卡同時掛載、文案相同或相近不含
// 圖名，每張都 alert 會讓 SR 重複播報 N 次（ABQ 的 loading
// fallback 不帶 role=status 也是同一理由）。只讓第一張掛載的卡
// 播報，其餘不帶 role（仍在 a11y tree、按鈕可聚焦）。
//
// ACF 時間窗接手：持有者常駐（chunk 卡留到 reload、ChartError
// 未重試）時，後來才發生的獨立錯誤（切粒度後另一圖失敗、常駐
// 卡之後的新 API 錯誤）若永遠無聲是退步。持有者取得槽位超過
// 時間窗後，新卡接手播報並移除舊持有者的 role（同一時間仍只有
// 一張帶 role）；時間窗內的同波掛載與快速重試再失敗仍只播一次。
// 注意這不是全頁唯一播報：StreamSummaryCards 等自有 role=alert
// 不在此槽位內（列殘餘）。
//
// claim 放在 ref callback（commit 期）而非 render 期 useState
// initializer：render 出錯時 React 會丟棄第一次 render 結果再
// 重做，initializer 已佔的槽位沒有 cleanup 釋放，會變成所有卡
// 都不播報；切換分頁時新卡也會在舊卡釋放前搶槽位。ref callback
// 在 commit 執行、舊卡釋放早於新卡掛上，且 role 與 DOM 插入在
// 同一個 task 完成，播報可靠。
const ALERT_SLOT_TAKEOVER_MS = 2000;

let alertSlotHolder: { el: HTMLDivElement; claimedAt: number } | null = null;

export function claimAlertSlot(el: HTMLDivElement): () => void {
  const now = Date.now();
  if (alertSlotHolder === null || now - alertSlotHolder.claimedAt > ALERT_SLOT_TAKEOVER_MS) {
    alertSlotHolder?.el.removeAttribute("role");
    alertSlotHolder = { el, claimedAt: now };
    el.setAttribute("role", "alert");
  }
  return () => {
    if (alertSlotHolder?.el === el) {
      alertSlotHolder = null;
    }
  };
}
