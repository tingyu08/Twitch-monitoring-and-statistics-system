/**
 * 判斷是不是 auth 類錯誤（token 已死），只以型別名/狀態碼判，
 * 不看 message 文案：HttpStatusCodeError 的 message 含請求 URL 與
 * 回應 body，5xx 的 body 若出現 unauthorized/401 字樣，文案比對會
 * 把暫時性錯誤誤判成 token 已死並觸發 token 處置。
 * Twurple 會拋 `InvalidTokenError` / `InvalidTokenTypeError`（無
 * statusCode，靠 name），以及帶 `statusCode` 的
 * `HttpStatusCodeError`（400/401 靠狀態碼）。不用 instanceof：
 * Twurple 以原生動態 import 載入，靜態 import 會被編成 require，
 * 且 name 判斷對跨 realm 錯誤也成立。
 *
 * 原本是 twitch-chat.service 的私有函式，抽出來讓
 * Helix follow-sync provider 的 onRefreshFailure 共用同一判斷。
 */
export function isAuthError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: string; statusCode?: number };
  if (err.name === "InvalidTokenError" || err.name === "InvalidTokenTypeError") return true;
  return err.statusCode === 400 || err.statusCode === 401;
}

/**
 * Twurple 錯誤的 message/stack 可能帶 token 端點完整 URL
 * （query string 內含 client_secret / refresh_token）。log 呼叫點只取
 * name 與 statusCode，不把原始 Error 交給 logger。
 */
export function describeTwitchError(error: unknown): { name: string; statusCode?: number } {
  if (!error || typeof error !== "object") {
    return { name: typeof error };
  }
  const err = error as { name?: unknown; statusCode?: unknown };
  return {
    name: typeof err.name === "string" ? err.name : "UnknownError",
    ...(typeof err.statusCode === "number" ? { statusCode: err.statusCode } : {}),
  };
}
