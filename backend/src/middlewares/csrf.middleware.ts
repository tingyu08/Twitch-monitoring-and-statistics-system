/**
 * CSRF Origin 檢查（第 6 輪審查 AEL / rescore-2 #36）。
 *
 * 原本只靠 auth cookie 的 SameSite=Lax：同站（same-site）但跨 origin 的
 * 子網域頁面、或 Lax 例外情境仍可帶 cookie 發狀態改變請求。這裡在
 * SameSite 之外加一層 Origin allowlist：
 * - 只管 mutating method（POST/PUT/PATCH/DELETE）且帶 auth_token 或
 *   refresh_token cookie 的請求——extension Bearer、EventSub webhook、
 *   匿名端點不帶登入 cookie，不受影響。
 * - Origin 存在：在 allowlist（前端 origin，與 CORS 同一份，另含
 *   TWITCH_ALLOWED_REDIRECT_URIS 的 origin——那些前端能登入就要能寫入）
 *   才放行，含字串 "null"（沙箱 iframe 等）一律 403。
 * - Origin 不存在才看 Sec-Fetch-Site：cross-site 擋，其餘放行。瀏覽器
 *   對 POST 必送 Origin，缺 Origin 的是 BFF server 端轉送（logout/
 *   refresh route handler）與非瀏覽器客戶端，CSRF 攻擊者無法讓瀏覽器
 *   省略 Origin；很舊的瀏覽器不送 Origin 時由 SameSite=Lax 補上。
 */
import type { Request, Response, NextFunction } from "express";
import { sendError } from "../utils/error-response";
import { createThrottledWarn } from "../utils/throttled-warn";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const AUTH_COOKIE_NAMES = ["auth_token", "refresh_token"] as const;

const warnCsrfRejected = createThrottledWarn("CSRF", "Rejected cross-origin mutating request");

function redirectUriOrigins(): string[] {
  return (process.env.TWITCH_ALLOWED_REDIRECT_URIS || "")
    .split(",")
    .map((uri) => uri.trim())
    .filter((uri) => uri.length > 0)
    .flatMap((uri) => {
      try {
        return [new URL(uri).origin];
      } catch {
        return [];
      }
    });
}

export function createCsrfOriginGuard(allowedOrigins: string[]) {
  const allowlist = new Set([...allowedOrigins, ...redirectUriOrigins()]);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!MUTATING_METHODS.has(req.method)) {
      next();
      return;
    }
    const cookies = (req as { cookies?: Record<string, unknown> }).cookies ?? {};
    if (!AUTH_COOKIE_NAMES.some((name) => typeof cookies[name] === "string" && cookies[name])) {
      next();
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin === "string" && origin.length > 0) {
      if (allowlist.has(origin)) {
        next();
        return;
      }
    } else if (req.headers["sec-fetch-site"] !== "cross-site") {
      next();
      return;
    }
    warnCsrfRejected(new Error(`method=${req.method} path=${req.path} origin=${origin ?? "-"}`));
    sendError(res, 403, "CSRF_ORIGIN_REJECTED", "Cross-origin request rejected");
  };
}
