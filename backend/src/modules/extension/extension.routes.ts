/**
 * Extension Routes
 * 瀏覽器擴充功能 API 路由
 *
 * P0 Security: Added dedicated JWT authentication
 */

import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { postHeartbeatHandler, getExtensionTokenHandler } from "./extension.controller";
import { extensionAuthMiddleware } from "./extension.middleware";
import type { ExtensionAuthRequest } from "./extension.middleware";
import { validateRequest } from "../../middlewares/validate.middleware";
import * as schemas from "./extension.schema";
import { createRateLimitStore } from "../../utils/rate-limit-store";
import { getApiRateLimitKey } from "../auth/auth-rate-limit";

const router = Router();

// 第 1 輪審查 #7：extension 路由專屬限流。共用 apiLimiter 是每 IP 每 15 分鐘
// 100 次且和 dashboard 共用額度，extension 每分鐘送一次 heartbeat 加上
// pending 重送爆量很容易撞到；而且 429 在舊版 extension 會直接丟資料。
// 所以 extension 路由跳過共用 apiLimiter（見 utils/rate-limit-store.ts 的
// shouldSkipApiRateLimit），改用以下三層。store 共用 Redis（無 Redis 時退回
// 內建 MemoryStore）；router 同一個實例掛在 /api/extension 與 /api/sync
// 兩個掛載點，額度共用，舊前端打 alias 也不會繞過限流。
const EXTENSION_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

// 未驗證流量總開關：擋住沒帶 token 的灌流量，額度給寬。
// 第 6 輪審查 GX：auth-token 有自己的 session 限流，排除於 IP 總開關外
//（共用 egress IP 下 1000/15min 仍可能被全站流量撞滿）
const extensionIpLimiter = rateLimit({
  windowMs: EXTENSION_RATE_LIMIT_WINDOW_MS,
  max: 1000,
  skip: (req) => req.path === "/auth-token",
  message: { error: "Too many requests, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
  store: createRateLimitStore("rl:ext:ip:"),
});

// POST /api/extension/auth-token：簽發 JWT，額度從嚴（每 session 30 次 / 15 分鐘）。
// 第 6 輪審查 GX：經 Vercel rewrite 進來共用 egress IP，IP key 會讓全站
// 共用 30 次額度；改 session key（比照 AI-1），匿名退回 IP。
const extensionTokenLimiter = rateLimit({
  windowMs: EXTENSION_RATE_LIMIT_WINDOW_MS,
  max: 30,
  keyGenerator: getApiRateLimitKey,
  message: { error: "Too many requests, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
  store: createRateLimitStore("rl:ext:tok:"),
});

// POST /api/extension/heartbeat：驗證後以 viewerId 為 key（NAT 後多使用者
// 不互相拖累），額度 300 次 / 15 分鐘。正常流量約 15 次 / 視窗，額度要容納
// pending 重送（extension 每 tick 最多 15 筆，見 background MAX_PENDING_RETRY_PER_TICK）。驗證未過不可能走到這裡，fallback 只是防禦。
const heartbeatViewerLimiter = rateLimit({
  windowMs: EXTENSION_RATE_LIMIT_WINDOW_MS,
  max: 300,
  message: { error: "Too many requests, please try again later." },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) =>
    (req as ExtensionAuthRequest).extensionUser?.viewerId ?? ipKeyGenerator(req.ip),
  store: createRateLimitStore("rl:ext:hb:"),
});

router.use(extensionIpLimiter);

// POST /api/extension/auth-token（舊掛載點 /api/sync/auth-token 為 alias，
// 見 app.ts；只為還開著舊版前端 bundle 的分頁保留）
// Generate extension JWT token (requires auth cookie from normal login)
router.post("/auth-token", extensionTokenLimiter, getExtensionTokenHandler);

// POST /api/extension/heartbeat
// P0 Security: Now uses JWT authentication via middleware
router.post(
  "/heartbeat",
  extensionAuthMiddleware,
  heartbeatViewerLimiter,
  validateRequest(schemas.heartbeatSchema),
  postHeartbeatHandler
);

export default router;
