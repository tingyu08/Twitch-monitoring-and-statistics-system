import { NextResponse } from "next/server";
import { NO_STORE_CACHE_CONTROL } from "./cache-control";

/**
 * 型別化錯誤回應 helper。
 *
 * XN 的 eslint 守門管不到 computed key、code: undefined、變數 status 配
 * { message }、先組變數再傳入；改走本 helper 後，形狀由型別保證：
 * - code 只能是下方登記表的前端自產 code，或經 parseUpstreamErrorCode
 *   驗證的上游透傳 code（品牌型別，裸 string 傳不進來）。新增自產 code
 *   請先登記進 KnownErrorCode，不要繞道手寫物件——server 層 eslint
 *   已禁止 .json() 帶錯誤/變數 status 或直接帶 error 欄位（XN 第 3 層）。
 *   SESSION_REFRESH_UNAVAILABLE 是 httpClient 合成保留字，不登記、
 *   server 不得送（比照後端 error-response 規則）。
 * - status 只能是錯誤 status 聯合，擋 errorResponse(200, ...) 誤用；
 *   新增 status 先確認前端對它的處理（refresh/翻譯）再加進聯合。
 * - Cache-Control 固定 private, no-store 且不可覆寫（現有錯誤回應全是
 *   私人 auth/統計端點；開放 headers 覆寫會踩大小寫 key 並存合併的坑）。
 *   目前唯一附加需求是限流的 Retry-After，走 options.retryAfter。
 *
 * httpClient 的合成 Response 在 client bundle、不能 import next/server，
 * 不走本 helper；其 body 以 satisfies OpenAPI Error schema 鎖形狀，
 * 另由 XN 第 1 層 eslint 守門。refresh route 原樣轉送上游 body/status
 * 是明示例外（上游形狀不在本 helper 管轄）。
 */

/**
 * 前端 route handler 自產的錯誤 code 登記表（SCREAMING_SNAKE）。
 * 後端 401 專屬 code（AUTH_TOKEN_INVALID 等）是上游透傳、不登記
 * 在此，清單見 docs/technical/api/openapi.yaml 共通規則與
 * Unauthorized 元件；透傳走 parseUpstreamErrorCode 品牌型別。
 */
export type KnownErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "RATE_LIMITED"
  | "INTERNAL_ERROR"
  | "BAD_GATEWAY"
  | "GATEWAY_TIMEOUT"
  | "AUTH_REFRESH_TOKEN_MISSING"
  | "CSRF_ORIGIN_REJECTED";

declare const upstreamErrorCodeBrand: unique symbol;

/** 上游透傳 code：只能由 parseUpstreamErrorCode 驗證後產生。 */
export type UpstreamErrorCode = string & { readonly [upstreamErrorCodeBrand]: true };

export type ErrorCode = KnownErrorCode | UpstreamErrorCode;

/** route handler 會回的錯誤 status；新增前先確認前端處理方式。 */
export type ErrorStatus = 400 | 401 | 403 | 429 | 500 | 502 | 504;

/** 統一錯誤 body 形狀（與 OpenAPI Error schema、後端 ApiErrorBody 一致）。 */
export interface ApiErrorBody {
  error: string;
  code: string;
}

// 上游 code 只在原樣透傳 status 時轉送，且須符合 SCREAMING_SNAKE
// 形狀（長度上限防上游塞超長字串進回應/log）。
const UPSTREAM_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * 從上游錯誤 body 取出並驗證 code 欄位；body 非物件或形狀不符回 null，
 * 呼叫端退回登記表的通用 code，不轉送上游原文。
 */
export function parseUpstreamErrorCode(body: unknown): UpstreamErrorCode | null {
  if (!body || typeof body !== "object") {
    return null;
  }
  const code = (body as { code?: unknown }).code;
  return typeof code === "string" && UPSTREAM_CODE_PATTERN.test(code)
    ? (code as UpstreamErrorCode)
    : null;
}

/**
 * 統一錯誤回應 { error: message, code }。回傳的 NextResponse 可再
 * cookies.set / headers.set（logout 清 cookie 依賴此可變性）。
 * retryAfter 為 null/undefined/空字串時不帶 Retry-After header。
 */
export function errorResponse(
  status: ErrorStatus,
  code: ErrorCode,
  message: string,
  options?: { retryAfter?: string | null }
): NextResponse<ApiErrorBody> {
  const headers: Record<string, string> = { "Cache-Control": NO_STORE_CACHE_CONTROL };
  if (options?.retryAfter) {
    headers["Retry-After"] = options.retryAfter;
  }
  return NextResponse.json({ error: message, code }, { status, headers });
}
