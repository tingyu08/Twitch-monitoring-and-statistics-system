/**
 * 第 3 輪審查 M5：判斷是不是 auth 類錯誤（token 已死）。
 * Twurple 會拋 `InvalidTokenError` / `InvalidTokenTypeError`，以及帶
 * `statusCode` 的 `HttpStatusCodeError`（400/401）；字串比對只當備案。
 *
 * 第 6 輪審查 DJ N1：原本是 twitch-chat.service 的私有函式，抽出來讓
 * Helix follow-sync provider 的 onRefreshFailure 共用同一判斷。
 */
export function isAuthError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: string; statusCode?: number; message?: string };
  if (err.name === "InvalidTokenError" || err.name === "InvalidTokenTypeError") return true;
  if (err.statusCode === 400 || err.statusCode === 401) return true;
  return /invalid(\s|_)?token|unauthorized|\b401\b/i.test(err.message ?? "");
}

/**
 * 第 6 輪審查 DK：Twurple 錯誤的 message/stack 可能帶 token 端點完整 URL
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
