/**
 * CSP 違規報告收集端點（第 6 輪審查 AEY，rescore-2 #22 工程準備）
 *
 * nonce + strict-dynamic 目前只以 Report-Only 送出（frontend/csp.js），
 * 本端點讓線上違規進後端 logger，作為日後評估切換強制版的依據；
 * 是否切換、何時切換仍待使用者拍板（#22 三選一），本批不切換。
 * Report-Only 的 report-uri 指向同源 /api/csp-report，經前端 rewrite
 * 進後端（單實例彙總才準；放前端 serverless 每 instance 各算各的）。
 *
 * 無 auth（瀏覽器自動送出，偽造擋不掉）：防護比照 client-error——
 * 專屬限流 + 16kb parser + 欄位 allowlist；另加簽名彙總與 log 節流，
 * 因為 blocked-uri 由攻擊者控制，「同簽名首次必記」若無上限等於
 * 無限寫 log。簽名數、每分鐘 log 量都有硬上限，超限只計數不記。
 * 狀態碼分開回（204/400/413/415/429）：切換強制版以「零報告」為
 * 依據之一，解析壞掉不能也長得像零報告。
 *
 * 掛載位置同 client-error：cookieParser 之後、全域 apiLimiter 與
 * 全域 JSON parser 之前（app.ts）。CSRF guard 在其之前：經 rewrite
 * 進來時 Origin 是前端 origin（allowlist 內）放行；直打後端不帶
 * 登入 cookie 也放行。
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

const cspReportRoutes = Router();

const perKeyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: rateLimitBody("Too many CSP reports, please try again later."),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: getApiRateLimitKey,
  store: createRateLimitStore("rl:csp-report:"),
});

const globalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: rateLimitBody("Too many CSP reports, please try again later."),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: () => "csp-report-global",
  store: createRateLimitStore("rl:csp-report-global:"),
});

const truncate = (max: number) => (value: string) => value.slice(0, max);

// report-uri 格式：{"csp-report": {...}}，欄位名帶連字號。
// allowlist + 截斷，未知欄位 strip 不進 log。
const cspReportBodySchema = z.object({
  "csp-report": z.object({
    "document-uri": z.string().transform(truncate(512)).optional(),
    "blocked-uri": z.string().transform(truncate(512)).optional(),
    "effective-directive": z.string().transform(truncate(64)).optional(),
    "violated-directive": z.string().transform(truncate(128)).optional(),
    disposition: z.string().transform(truncate(16)).optional(),
    "status-code": z.number().int().optional(),
    "source-file": z.string().transform(truncate(512)).optional(),
    "line-number": z.number().int().optional(),
  }),
});

// blocked-uri 關鍵字（inline/eval/data 等）不是 URL，取 origin 會遺失，
// 也是最有診斷價值的類別；其餘只留 origin，去 path/query 防 log 注入
// 與識別段外洩。
const BLOCKED_KEYWORDS = new Set(["inline", "eval", "data", "blob", "about", "self", ""]);

function sanitizeBlockedUri(raw: string | undefined): string {
  if (!raw) return "";
  if (BLOCKED_KEYWORDS.has(raw)) return raw;
  try {
    return new URL(raw).origin;
  } catch {
    return "unparseable";
  }
}

function sanitizeDocumentPath(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return normalizeRoutePath(new URL(raw).pathname);
  } catch {
    return undefined;
  }
}

// 簽名彙總：directive + blocked origin。硬上限防攻擊者用隨機
// blocked-uri 灌爆 Map 與 log；每分鐘 log 總量另設上限。
const MAX_SIGNATURES = 200;
const MAX_LOGS_PER_MINUTE = 30;
const signatureCounts = new Map<string, number>();
let overflowCount = 0;
let logWindowStart = 0;
let logsInWindow = 0;

function shouldLog(signature: string, now: number): { log: boolean; count: number } {
  if (now - logWindowStart >= 60_000) {
    logWindowStart = now;
    logsInWindow = 0;
  }
  let count: number;
  if (signatureCounts.has(signature) || signatureCounts.size < MAX_SIGNATURES) {
    count = (signatureCounts.get(signature) ?? 0) + 1;
    signatureCounts.set(signature, count);
  } else {
    overflowCount += 1;
    count = overflowCount;
    signature = "__overflow__";
  }
  const due = count === 1 || count % 100 === 0;
  if (!due || logsInWindow >= MAX_LOGS_PER_MINUTE) return { log: false, count };
  logsInWindow += 1;
  return { log: true, count };
}

/** 測試用：重置彙總狀態。 */
export function resetCspReportAggregationForTest(): void {
  signatureCounts.clear();
  overflowCount = 0;
  logWindowStart = 0;
  logsInWindow = 0;
}

cspReportRoutes.post(
  "/",
  perKeyLimiter,
  globalLimiter,
  // report-uri 送 application/csp-report；application/json 一併接受
  // 供手動觸發驗證（切換強制版前須先故意觸發一次確認收集有效）。
  express.json({ limit: "16kb", type: ["application/csp-report", "application/json"] }),
  validateRequest({ body: cspReportBodySchema }),
  (req: Request, res: Response) => {
    const report = (req.body as z.infer<typeof cspReportBodySchema>)["csp-report"];
    const directive =
      report["effective-directive"] ?? report["violated-directive"]?.split(" ")[0] ?? "unknown";
    const blocked = sanitizeBlockedUri(report["blocked-uri"]);
    const { log, count } = shouldLog(`${directive}|${blocked}`, Date.now());
    if (log) {
      logger.warn("CSP_REPORT", "CSP violation reported (Report-Only)", {
        directive,
        blockedUri: blocked,
        documentPath: sanitizeDocumentPath(report["document-uri"]),
        disposition: report.disposition,
        statusCode: report["status-code"],
        sourceFile: sanitizeDocumentPath(report["source-file"]),
        lineNumber: report["line-number"],
        signatureCount: count,
        userAgent: req.headers["user-agent"]?.slice(0, 256),
      });
    }
    res.status(204).end();
  }
);

export default cspReportRoutes;
