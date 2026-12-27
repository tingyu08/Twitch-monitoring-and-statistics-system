import { rateLimitBody } from "../../utils/error-response";
import { createHmac, timingSafeEqual } from "crypto";
import { isIP } from "net";
import type { Request } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { createRateLimitStore } from "../../utils/rate-limit-store";
import { verifyTokenForRateLimitKey } from "../../utils/jwt.utils";
import { getStringField } from "../../utils/request-values";
import { logger } from "../../utils/logger";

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
 * 前端經 Vercel rewrite / route handler 打後端時，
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
// 驗簽生效狀態 log：後端有 secret 不證明前端有設同值（沒設就沒有
// header、值不同就驗不過，兩者都默默退回共用桶）。首次驗簽成功記
// 一次 info 供部署驗證；有 secret 卻驗不過時節流 warn（每小時至多
// 一筆，附累計數分辨缺 header 與簽章錯），不印 IP 與簽章。
const EXCHANGE_VERIFY_WARN_INTERVAL_MS = 60 * 60 * 1000;
const exchangeVerifyStats = { success: 0, missingHeader: 0, badSignature: 0 };
let exchangeVerifyLogged = false;
let exchangeVerifyLastWarnAt = 0;

function logExchangeVerifyOutcome(outcome: keyof typeof exchangeVerifyStats): void {
  exchangeVerifyStats[outcome] += 1;
  if (process.env.NODE_ENV !== "production") return;
  if (outcome === "success") {
    if (!exchangeVerifyLogged) {
      exchangeVerifyLogged = true;
      logger.info("AuthRateLimit", "exchange 客戶端 IP 簽章驗證已生效，限流以客戶端 IP 計數");
    }
    return;
  }
  const now = Date.now();
  if (now - exchangeVerifyLastWarnAt < EXCHANGE_VERIFY_WARN_INTERVAL_MS) return;
  exchangeVerifyLastWarnAt = now;
  logger.warn(
    "AuthRateLimit",
    `exchange 客戶端 IP 簽章未驗證通過，限流退回共用來源 IP 計數；` +
      `累計成功 ${exchangeVerifyStats.success}、缺 header ${exchangeVerifyStats.missingHeader}、` +
      `簽章不符 ${exchangeVerifyStats.badSignature}。` +
      `請確認前端與後端 EXCHANGE_CLIENT_IP_SECRET 同值且前端已重新部署。`
  );
}

export function getExchangeRateLimitKey(req: Request): string {
  const secret = process.env.EXCHANGE_CLIENT_IP_SECRET;
  const clientIp = req.headers?.["x-exchange-client-ip"];
  const signature = req.headers?.["x-exchange-client-ip-signature"];
  if (secret) {
    if (typeof clientIp !== "string" || typeof signature !== "string") {
      logExchangeVerifyOutcome("missingHeader");
    } else if (
      isIP(clientIp) &&
      /^[0-9a-f]{64}$/.test(signature) &&
      timingSafeEqual(
        createHmac("sha256", secret).update(clientIp).digest(),
        Buffer.from(signature, "hex")
      )
    ) {
      logExchangeVerifyOutcome("success");
      return ipKeyGenerator(clientIp);
    } else {
      logExchangeVerifyOutcome("badSignature");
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
