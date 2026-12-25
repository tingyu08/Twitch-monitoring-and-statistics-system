/**
 * 統一 API 錯誤回應格式（第 6 輪審查 VU / rescore ERR-3）。
 *
 * 格式：{ error, code, details? }
 * - error：人類可讀訊息。前端 httpClient.resolveErrorMessage 優先讀
 *   error、其次 message，所以訊息放 error 欄位即相容，不需雙寫 message。
 * - code：SCREAMING_SNAKE 機器可讀代碼（沿用 AppError.code 慣例；
 *   通用情況用 NOT_FOUND/FORBIDDEN/INTERNAL_ERROR 等，模組特有才加前綴）。
 * - details：選填的結構化補充（陣列或物件皆可），不要放敏感資訊。
 *
 * 遷移狀態：auth.controller、viewer-privacy.controller、
 * validate.middleware、app.ts 全域 handler 與 JSON 404 已遷移；
 * 其餘 controller 的 { error } 回應逐步改用 sendError 補 code，
 * 在遷移完成前 OpenAPI Error schema 的 code 標為選填。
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
