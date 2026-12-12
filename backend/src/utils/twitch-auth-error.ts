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
