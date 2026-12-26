/**
 * 統一 API 錯誤回應格式（第 6 輪審查 VU / rescore ERR-3，WX 完成遷移）。
 *
 * 格式：{ error, code, details? }
 * - error：人類可讀訊息。前端 httpClient.resolveErrorMessage 優先讀
 *   error、其次 message，所以訊息放 error 欄位即相容，不需雙寫 message。
 * - code：SCREAMING_SNAKE 機器可讀代碼（沿用 AppError.code 慣例；
 *   通用情況用 NOT_FOUND/FORBIDDEN/INTERNAL_ERROR 等，模組特有才加前綴）。
 * - details：選填的結構化補充（陣列或物件皆可），不要放敏感資訊。
 *
 * code 選用規則（WX）：
 * - 有型別錯誤（AppError 子類）時送 error.code，不要另發明通用 code
 *   蓋掉服務層已定義的（如 TEMPLATE_NOT_FOUND、CHANNEL_NOT_FOUND、
 *   TWITCH_PERMISSION_DENIED、SUBSCRIPTION_LIMIT_EXCEEDED）。
 * - 沒有型別錯誤時依 status 給通用 code（BAD_REQUEST/UNAUTHORIZED/
 *   FORBIDDEN/NOT_FOUND/INTERNAL_ERROR/SERVICE_UNAVAILABLE/
 *   GATEWAY_TIMEOUT/BAD_GATEWAY）；具名資源 404 用 <RESOURCE>_NOT_FOUND 與未知
 *   路徑的 NOT_FOUND 區分。
 * - auth token 類沿用 auth.controller 既有命名：格式錯誤/過期
 *   AUTH_TOKEN_INVALID、tokenVersion 失效 AUTH_TOKEN_INVALIDATED、
 *   viewer 不存在 AUTH_USER_NOT_FOUND；extension 不另加前綴。
 * - 本站限流 RATE_LIMITED；Twitch 上游限流 TWITCH_RATE_LIMITED（AET #71，
 *   streamer settings 429，帶 Retry-After）。兩者前端皆有專屬翻譯。
 * - 前端保留字 REQUEST_TIMEOUT/SESSION_REFRESH_UNAVAILABLE/
 *   INVALID_RESPONSE 是 httpClient 合成的，後端不得另作他義。
 *
 * 遷移狀態：全後端 JSON 錯誤回應已統一帶 code。純 { error } 改走
 * sendError；需額外欄位的形狀保留手寫只補 code——admin 的
 * { success:false } envelope、health 探針 { status, degraded, ... }、
 * revenue export 的 suggestion、app.ts dev 分支的 message/stack。
 * ZP 已文件化全部 500 形狀（OpenAPI InternalError/AdminInternalError
 * 與 inline 特殊），新增手寫 500 形狀須同步文件與稽核表。
 * 例外（非 JSON API 契約，不帶 code）：twurple-eventsub 純文字
 * "Not OK"（Twitch webhook）、websocket gateway 的 engine.io 403 與
 * connect_error（socket 協定）。XI 已補 monitoring.routes 403 的 code
 * 並移除 eslint 例外，OpenAPI Error schema 的 code 亦已改必填。
 */

import type { Response } from "express";

export interface ApiErrorBody {
  error: string;
  code: string;
  details?: unknown;
}

export function sendError(
  res: Response,
  status: number,
  code: string,
  message: string,
  details?: unknown
): Response {
  const body: ApiErrorBody = { error: message, code };
  if (details !== undefined) {
    body.details = details;
  }
  return res.status(status).json(body);
}

/**
 * express-rate-limit 的 message body（WX）：13 處限流共用，
 * 統一帶 RATE_LIMITED code 供前端對照表翻譯。
 */
export function rateLimitBody(message: string): ApiErrorBody {
  return { error: message, code: "RATE_LIMITED" };
}
