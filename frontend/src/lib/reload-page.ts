/**
 * 第 6 輪審查 ABX：整頁重新整理。抽成小函式是為了測試可 mock
 * （jsdom 的 window.location.reload 無法 spy/defineProperty）。
 * chunk 載入失敗時 React.lazy 快取 rejected 狀態，remount 無效，
 * 只有整頁 reload 能拿新 HTML/新 chunk URL 恢復。
 */
export function reloadPage(): void {
  window.location.reload();
}
