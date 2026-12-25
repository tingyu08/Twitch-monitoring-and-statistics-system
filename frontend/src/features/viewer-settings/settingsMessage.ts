import type { SetSettingsMessage, SettingsMessage } from "./types";

/**
 * 排程清除自己設的那則訊息（ABM）：到期時以物件身分比對，
 * 目前訊息已被後來的操作取代（跨 hook 或同文案連發）就不清，
 * 回傳 prev 同參照讓 React bail out。三 hook 共用，取代逐 hook
 * 保存 timer 取消（取消只能取消自己的，解不了跨 hook 互清）。
 */
export function scheduleMessageClear(
  setMessage: SetSettingsMessage,
  message: SettingsMessage,
  delayMs: number
): void {
  setTimeout(() => {
    setMessage((prev) => (prev === message ? null : prev));
  }, delayMs);
}
