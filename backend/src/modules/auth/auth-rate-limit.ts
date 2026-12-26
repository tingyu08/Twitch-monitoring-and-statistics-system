import { rateLimitBody } from "../../utils/error-response";
import { createHmac, timingSafeEqual } from "crypto";
import { isIP } from "net";
import type { Request } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { createRateLimitStore } from "../../utils/rate-limit-store";
import { verifyTokenForRateLimitKey } from "../../utils/jwt.utils";
import { getStringField } from "../../utils/request-values";

const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const isDev = process.env.NODE_ENV === "development";

function viewerSessionKey(
  req: Request,
  cookieName: "auth_token" | "refresh_token",
  tokenType: "access" | "refresh"
): string | null {
  const token = getStringField(req.cookies, cookieName);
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
 * AI-1：前端經 Vercel rewrite / route handler 打後端時，
 * 後端看到的來源 IP 可能是共用 egress IP。已登入 API 改以驗證過的
 * viewer session 為限流 key；匿名或偽造 token 仍回到 IP key。
 */
export function getApiRateLimitKey(req: Request): string {
  // access cookie 過期被瀏覽器刪掉後，只剩 refresh_token；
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
  message: rateLimitBody("Too many refresh attempts, please try again later."),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: getRefreshRateLimitKey,
  skipFailedRequests: true, // 5xx 不扣額度
  requestWasSuccessful: (_req, res) => res.statusCode < 500,
  store: createRateLimitStore("rl:auth:refresh:"),
});

// logout 專屬限流；無有效簽章 skip（不查 DB、不可落共用 IP 桶）
export const logoutLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: isDev ? 100 : 30,
  message: rateLimitBody("Too many logout attempts, please try again later."),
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

/**
 * exchange 由 Vercel callback server-to-server 呼叫，
 * req.ip 是共用 egress IP；匿名者自填 state cookie 反覆打 callback，
 * 就能耗盡共用額度讓正常登入吃 429。callback 以 server-only 共用密鑰
 * EXCHANGE_CLIENT_IP_SECRET 對客戶端 IP 簽 HMAC 後以 header 傳入，
 * 驗簽通過才以客戶端 IP 為 key；未設定密鑰或驗簽失敗退回 req.ip
 * （直打後端/經 rewrite 的請求無法偽造他人 IP 桶）。
 */
export function getExchangeRateLimitKey(req: Request): string {
  const secret = process.env.EXCHANGE_CLIENT_IP_SECRET;
  const clientIp = req.headers?.["x-exchange-client-ip"];
  const signature = req.headers?.["x-exchange-client-ip-signature"];
  if (
    secret &&
    typeof clientIp === "string" &&
    isIP(clientIp) &&
    typeof signature === "string" &&
    /^[0-9a-f]{64}$/.test(signature)
  ) {
    const expected = createHmac("sha256", secret).update(clientIp).digest();
    if (timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
      return ipKeyGenerator(clientIp);
    }
  }
  return ipKeyGenerator(req.ip ?? "");
}

// exchange 是 Vercel server-to-server 呼叫，來源可能是共用 egress IP；
// 額度需容納正常登入量，但仍保留 IP 上限擋無效 code 灌流量。
// key 改 getExchangeRateLimitKey，設定共用密鑰後以客戶端 IP 計數。
export const exchangeLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: isDev ? 1000 : 300,
  keyGenerator: getExchangeRateLimitKey,
  message: rateLimitBody("Too many authentication attempts, please try again later."),
  standardHeaders: true,
  legacyHeaders: false,
  store: createRateLimitStore("rl:auth:exchange:"),
});
