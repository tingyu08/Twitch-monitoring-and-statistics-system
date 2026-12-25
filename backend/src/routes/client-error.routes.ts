/**
 * 前端 render 錯誤回報端點（第 6 輪審查 VV，ERR-1）
 *
 * 正式環境前端 error boundary 原本只顯示 digest、錯誤本身不回報，
 * 營運端無從得知 render 錯誤。改由前端 POST 到此第一方端點寫入
 * 後端 logger（不引入外部錯誤追蹤服務，那是待使用者決策）。
 *
 * 無 auth：render 錯誤可能發生在未登入或 global 層，偽造回報擋不掉，
 * 因此防護重點是限流 + payload 上限 + 遮罩，且只寫 warn 等級的
 * CLIENT_ERROR 分類（可經 LOG_MUTE_CATEGORIES 靜音），不觸發告警。
 *
 * 掛載位置在 app.ts 的 cookieParser 之後、全域 apiLimiter 與全域
 * JSON parser 之前：自帶 limiter 與 16kb parser，不吃共用 API 額度，
 * 也不會先被 1mb 全域 parser 解析。413 / 壞 JSON 仍走全域 error handler。
 */
import { rateLimitBody } from "../utils/error-response";
import { Router, Request, Response } from "express";
import express from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";

import { validateRequest } from "../middlewares/validate.middleware";
import { getApiRateLimitKey } from "../modules/auth/auth-rate-limit";
import { logger } from "../utils/logger";
import { normalizeRoutePath } from "../utils/performance-monitor";
import { createRateLimitStore } from "../utils/rate-limit-store";

const clientErrorRoutes = Router();

// 前端經 Vercel rewrite 進來時共用 egress IP：每 key 限流沿用
// getApiRateLimitKey（已登入者以 viewer session 分桶），另加固定 key
// 的全站上限，擋換 IP 直打後端的 log flooding。
const perKeyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: rateLimitBody("Too many error reports, please try again later."),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: getApiRateLimitKey,
  store: createRateLimitStore("rl:client-error:"),
});

const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: rateLimitBody("Too many error reports, please try again later."),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: () => "client-error-global",
  store: createRateLimitStore("rl:client-error-global:"),
});

// allowlist 欄位；超長截斷而非拒絕（stack 截到 2000 控制 log 量），
// 未知欄位由 zod 預設 strip，不進 log。第 6 輪審查 ZG：query 同樣
// 刻意不 strict——無 auth 的錯誤回報 beacon 嚴格化只會遺失回報，
// 無反向操作風險（與 extension heartbeat 同類豁免）。
const truncate = (max: number) => (value: string) => value.slice(0, max);

const clientErrorBodySchema = z.object({
  boundary: z.enum(["locale", "global"]),
  message: z.string().transform(truncate(500)),
  stack: z.string().transform(truncate(2000)).optional(),
  digest: z.string().transform(truncate(128)).optional(),
  path: z.string().transform(truncate(512)).optional(),
  locale: z.string().transform(truncate(16)).optional(),
});

clientErrorRoutes.post(
  "/",
  perKeyLimiter,
  globalLimiter,
  express.json({ limit: "16kb" }),
  validateRequest({ body: clientErrorBodySchema }),
  (req: Request, res: Response) => {
    const body = req.body as z.infer<typeof clientErrorBodySchema>;
    // 使用者輸入只放物件參數（logger 會遮罩敏感鍵與字串內的
    // token/secret，換行也由序列化跳脫），不拼進訊息字串。
    // path 含 viewerId/channelId 等識別段，過 normalizeRoutePath
    // 與 app.ts 錯誤 log 的作法一致（只套 path，不套 message/stack）。
    logger.warn("CLIENT_ERROR", "Frontend render error reported", {
      boundary: body.boundary,
      message: body.message,
      stack: body.stack,
      digest: body.digest,
      path: body.path ? normalizeRoutePath(body.path) : undefined,
      locale: body.locale,
      userAgent: req.headers["user-agent"]?.slice(0, 256),
    });
    res.status(204).end();
  }
);

export default clientErrorRoutes;
