import type { Request } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { createRateLimitStore } from "../../utils/rate-limit-store";
import { verifyTokenForRateLimitKey } from "./jwt.utils";

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const isDev = process.env.NODE_ENV === "development";

function viewerSessionKey(
  req: Request,
  cookieName: "auth_token" | "refresh_token",
  tokenType: "access" | "refresh"
): string | null {
  const token = req.cookies?.[cookieName];
  if (typeof token === "string" && token) {
    const payload = verifyTokenForRateLimitKey(token, tokenType);
    if (payload?.viewerId) {
      // tokenVersion 納入 key：登出後舊 token 簽章仍有效，但只能消耗
      // 自己已撤銷 session 的 bucket，不能耗盡新 session 的額度。
      return `viewer:${payload.viewerId}:v${payload.tokenVersion ?? "none"}`;
    }
  }
  return null;
}

/**
 * 第 5 輪審查 AI-1：前端經 Vercel rewrite / route handler 打後端時，
 * 後端看到的來源 IP 可能是共用 egress IP。已登入 API 改以驗證過的
 * viewer session 為限流 key；匿名或偽造 token 仍回到 IP key。
 */
export function getApiRateLimitKey(req: Request): string {
  // SP：access cookie 過期被瀏覽器刪掉後，只剩 refresh_token；
  // 退回它當 key，避免已登入者掉進共用 IP 桶拿 429 而非 401。
  return (
    viewerSessionKey(req, "auth_token", "access") ??
    viewerSessionKey(req, "refresh_token", "refresh") ??
    ipKeyGenerator(req.ip ?? "")
  );
}

export function getRefreshRateLimitKey(req: Request): string {
  return viewerSessionKey(req, "refresh_token", "refresh") ?? ipKeyGenerator(req.ip ?? "");
}

export const refreshLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: isDev ? 100 : 30,
  message: { error: "Too many refresh attempts, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: getRefreshRateLimitKey,
  skipFailedRequests: true, // TA：5xx 不扣額度
  requestWasSuccessful: (_req, res) => res.statusCode < 500,
  store: createRateLimitStore("rl:auth:refresh:"),
});

// SW：logout 專屬限流；無有效簽章 skip（不查 DB、不可落共用 IP 桶）
export const logoutLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: isDev ? 100 : 30,
  message: { error: "Too many logout attempts, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) =>
    viewerSessionKey(req, "auth_token", "access") ??
    viewerSessionKey(req, "refresh_token", "refresh") ??
    "anonymous",
  skip: (req) =>
    !viewerSessionKey(req, "auth_token", "access") &&
    !viewerSessionKey(req, "refresh_token", "refresh"),
  store: createRateLimitStore("rl:auth:logout:"),
});

// exchange 是 Vercel server-to-server 呼叫，來源可能是共用 egress IP；
// 額度需容納正常登入量，但仍保留 IP 上限擋無效 code 灌流量。
export const exchangeLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: isDev ? 1000 : 300,
  message: {
    error: "Too many authentication attempts, please try again later.",
  },
  standardHeaders: true,
  legacyHeaders: false,
  store: createRateLimitStore("rl:auth:exchange:"),
});
