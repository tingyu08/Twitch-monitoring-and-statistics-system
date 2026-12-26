// 第 6 輪審查 ACB/ACF/ACJ：錯誤卡 role="alert" 播報槽位，
// ChartChunkErrorCard（chunk/render 失敗）、ChartError（API 資料
// 失敗）、StreamSummaryCards 錯誤區與 revenue 三面板錯誤 UI 共用。
// 同一波故障（共用 chunk 失敗、同一支 BFF 壞資料、多支 API 同時
// 失敗）同頁多張錯誤卡同時掛載、文案相同或相近不含圖名，每張都
// alert 會讓 SR 重複播報 N 次（ABQ 的 loading fallback 不帶
// role=status 也是同一理由）。只讓第一張掛載的卡播報，其餘不帶
// role（仍在 a11y tree、按鈕可聚焦）。
//
// ACF 時間窗接手：持有者常駐（chunk 卡留到 reload、ChartError
// 未重試）時，後來才發生的獨立錯誤（切粒度後另一圖失敗、常駐
// 卡之後的新 API 錯誤）若永遠無聲是退步。持有者取得槽位超過
// 時間窗後，新卡接手播報並移除舊持有者的 role（同一時間仍只有
// 一張帶 role）；時間窗內的同波掛載仍只播一次。持有者自己重試
// 再失敗會先卸載釋放、重掛重新取得並重播（無資料時 refetch
// 回到 pending、錯誤區卸載）；非持有者快速重試再失敗仍無聲。
//
// ACJ 優先序：StreamSummaryCards 是 streamer 頁主要內容，錯誤
// 文案是共用 API 錯誤；GameStatsChart 自抓不重試、文案只提遊戲
// 統計，5xx 同波時會比等重試的 summary 先掛載佔槽，summary
// 無聲會讓使用者誤以為只有遊戲統計壞掉。優先 claim 在時間窗內
// 可搶非優先持有者（該波播兩次，與 ACJ 前硬編 role 的現況相同、
// 不更吵；summary 先到則只播一次），反向不行，逾窗照舊接手。
// 不做預留：summary 可能被隱藏或成功，還要多管計時器。
//
// claim 放在 ref callback（commit 期）而非 render 期 useState
// initializer：render 出錯時 React 會丟棄第一次 render 結果再
// 重做，initializer 已佔的槽位沒有 cleanup 釋放，會變成所有卡
// 都不播報；切換分頁時新卡也會在舊卡釋放前搶槽位。ref callback
// 在 commit 執行、舊卡釋放早於新卡掛上，且 role 與 DOM 插入在
// 同一個 task 完成，播報可靠。
//
// ACJ cleanup 移除 role：錯誤區與正常內容同位置同型別 div 時
// React 沿用同一 DOM 節點（如 summary 錯誤 div 與 StatCards
// grid、revenue spinner/錯誤/成功根 div），只清 holder 不移除
// role 會讓正常內容殘留 role="alert"。呼叫端仍應讓錯誤區真的
// 重掛（key 或獨立元件型別），維持「role 與 DOM 插入同一
// task」的播報前提，cleanup 移除是第二層防護。
const ALERT_SLOT_TAKEOVER_MS = 2000;

let alertSlotHolder: { el: HTMLDivElement; claimedAt: number; priority: boolean } | null = null;

function claim(el: HTMLDivElement, priority: boolean): () => void {
  const now = Date.now();
  if (
    alertSlotHolder === null ||
    now - alertSlotHolder.claimedAt > ALERT_SLOT_TAKEOVER_MS ||
    (priority && !alertSlotHolder.priority)
  ) {
    alertSlotHolder?.el.removeAttribute("role");
    alertSlotHolder = { el, claimedAt: now, priority };
    el.setAttribute("role", "alert");
  }
  return () => {
    if (alertSlotHolder?.el === el) {
      el.removeAttribute("role");
      alertSlotHolder = null;
    }
  };
}

export function claimAlertSlot(el: HTMLDivElement): () => void {
  return claim(el, false);
}

export function claimPriorityAlertSlot(el: HTMLDivElement): () => void {
  return claim(el, true);
}
