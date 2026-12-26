/**
 * popup 向 background 取狀態的輪詢接線抽出
 * App.tsx，讓它在 node 環境（無 jsdom）也能用 chrome stub + fake
 * timers 測：立即送 GET_STATUS、每 5 秒再送、清理後不再送。
 * React 掛載/卸載真的呼叫 subscribe/清理仍未驗（無 DOM 測試環境）。
 */
import type { GetStatusMessage, StatusResponse } from "./messages";

/** GET_STATUS 回應形狀與 background 共用同一判別聯集定義。 */
export type PopupStatus = StatusResponse;

export const POPUP_STATUS_POLL_MS = 5000;

/**
 * 訂閱 popup 狀態：立即查一次，之後每 POPUP_STATUS_POLL_MS 查一次。
 * background 無回應時 callback 收到 undefined（呼叫端以未登入呈現）。
 * 回傳清理函式，呼叫後不再輪詢。
 */
export function subscribeStatus(onStatus: (status: PopupStatus | undefined) => void): () => void {
  const query = () => {
    chrome.runtime.sendMessage(
      { type: "GET_STATUS" } satisfies GetStatusMessage,
      (response: PopupStatus) => {
        onStatus(response);
      }
    );
  };
  query();
  const interval = setInterval(query, POPUP_STATUS_POLL_MS);
  return () => clearInterval(interval);
}
