import { getApiUrl } from "./api/getApiUrl";

/**
 * 第 6 輪審查 VV（ERR-1）：把 render 錯誤回報到第一方後端端點
 * （POST /api/client-error，寫入後端 logger；不引入外部追蹤服務）。
 *
 * - 只在 production 送出，development 維持 console 診斷。
 * - 同一錯誤 session 內去重、單 session 上限 5 次，避免錯誤迴圈
 *   灌爆端點（後端另有每 key 20 次/分、全站 60 次/分限流）。
 * - 只送 pathname 不送 query（query 可能帶 code/token）。
 * - 絕不丟錯：回報失敗不能讓 error boundary 自己再出錯。
 */

const MAX_REPORTS_PER_SESSION = 5;

const reportedKeys = new Set<string>();
let reportCount = 0;

/** 測試用：重置去重與計數狀態 */
export function resetClientErrorReportsForTests(): void {
  reportedKeys.clear();
  reportCount = 0;
}

export function reportClientError(
  error: Error & { digest?: string },
  boundary: "locale" | "global"
): void {
  try {
    if (process.env.NODE_ENV !== "production") {
      return;
    }
    // production 的 server 錯誤 message 多為同一句通用文字，
    // 去重鍵優先用 digest，否則不同錯誤會被併掉。
    const dedupeKey = error.digest ?? `${error.name}:${error.message}`;
    if (reportedKeys.has(dedupeKey) || reportCount >= MAX_REPORTS_PER_SESSION) {
      return;
    }
    reportedKeys.add(dedupeKey);
    reportCount += 1;

    const payload = {
      boundary,
      message: error.message.slice(0, 500),
      stack: error.stack?.slice(0, 2000),
      digest: error.digest,
      path: typeof window !== "undefined" ? window.location.pathname : undefined,
      locale:
        typeof document !== "undefined" ? document.documentElement.lang || undefined : undefined,
    };

    // render 錯誤時頁面還在，fetch keepalive 即可，不需 sendBeacon。
    // jest.setup 的 fetch mock 可能回 undefined，Promise.resolve 包住再 catch。
    void Promise.resolve(
      fetch(getApiUrl("/api/client-error"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true,
        credentials: "include",
      })
    ).catch(() => undefined);
  } catch {
    // 回報本身失敗就放棄，不影響 error boundary 顯示
  }
}
