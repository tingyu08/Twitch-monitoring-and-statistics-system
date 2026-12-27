/**
 * 整頁重新整理與整頁導覽。抽成小函式是為了測試可 mock
 * （jsdom 的 window.location.reload 無法 spy/defineProperty）。
 * chunk 載入失敗時 React.lazy 快取 rejected 狀態，remount 無效，
 * 只有整頁 reload 能拿新 HTML/新 chunk URL 恢復。
 */
export function reloadPage(): void {
  window.location.reload();
}

/**
 * 整頁導覽到指定路徑（取代目前歷史紀錄，不多留一筆）。
 * 語言切換必須走整頁：next-intl middleware 只在 document 請求
 * 寫 NEXT_LOCALE cookie，站內軟導覽的背景請求不會寫，之後點
 * 無語系前綴的連結就會被 Accept-Language 判定蓋回去；client
 * router 快取也不知道 cookie 已變，軟導覽可能直接給舊語言結果。
 */
export function replacePage(url: string): void {
  window.location.replace(url);
}
