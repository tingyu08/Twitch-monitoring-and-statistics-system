/**
 * CSP 違規報告收集端點
 *
 * nonce + strict-dynamic 已強制執行（frontend/csp.js），
 * 本端點讓線上違規進後端 logger 供持續觀察。
 * 強制版的 report-uri 指向同源 /api/csp-report，經前端 rewrite
 * 進後端（單實例彙總才準；放前端 serverless 每 instance 各算各的）。
 *
 * 無 auth（瀏覽器自動送出，偽造擋不掉）：防護比照 client-error——
 * 專屬限流 + 16kb parser + 欄位 allowlist；另加簽名彙總與 log 節流，
 * 因為 blocked-uri 由攻擊者控制，「同簽名首次必記」若無上限等於
 * 無限寫 log。簽名數、每分鐘 log 量都有硬上限，超限只計數不記。
 * 狀態碼分開回（204/400/413/415/429）：解析壞掉不能長得像零報告，
 * 否則違規被擋了也看不見。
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

// 簽名彙總：directive + blocked origin。表有硬上限防攻擊者用隨機
// blocked-uri 灌爆 Map 與 log；滿了淘汰最久未出現的簽名（LRU），
// 不可滿了就永遠不再收新簽名，否則灌滿後真違規再也不記錄、
// 會誤導強制版切換判斷。被淘汰的簽名再出現時 count 從 1 重算、
// 視為首次必記；每分鐘 log 總量另設上限，持續灌新簽名最多把
// log 頂到該上限（30 筆/分）。首次/每百次到期但撞上每分鐘上限
// 時不消耗到期資格，下一筆同簽名仍會補記；被壓掉的筆數在換窗
// 時彙總回報，保留「正在被灌」的訊號。
const MAX_SIGNATURES = 200;
const MAX_LOGS_PER_MINUTE = 30;
interface SignatureEntry {
  count: number;
  logged: boolean;
  nextLogAt: number;
}
const signatureCounts = new Map<string, SignatureEntry>();
let logWindowStart = 0;
let logsInWindow = 0;
let suppressedInWindow = 0;

/** 匯出供測試直接驅動彙總（走 HTTP 會先撞限流，測不到滿表）。 */
export function shouldLogCspReport(
  signature: string,
  now: number
): { log: boolean; count: number; suppressed: number } {
  let suppressed = 0;
  if (now - logWindowStart >= 60_000) {
    suppressed = suppressedInWindow;
    suppressedInWindow = 0;
    logWindowStart = now;
    logsInWindow = 0;
  }
  let entry = signatureCounts.get(signature);
  if (entry) {
    // 移到尾端標記最近使用，淘汰時先走最久未出現者
    signatureCounts.delete(signature);
    entry.count += 1;
  } else {
    if (signatureCounts.size >= MAX_SIGNATURES) {
      const oldest = signatureCounts.keys().next().value;
      if (oldest !== undefined) signatureCounts.delete(oldest);
    }
    entry = { count: 1, logged: false, nextLogAt: 100 };
  }
  signatureCounts.set(signature, entry);
  const due = !entry.logged || entry.count >= entry.nextLogAt;
  if (!due) return { log: false, count: entry.count, suppressed };
  if (logsInWindow >= MAX_LOGS_PER_MINUTE) {
    suppressedInWindow += 1;
    return { log: false, count: entry.count, suppressed };
  }
  logsInWindow += 1;
  entry.logged = true;
  entry.nextLogAt = entry.count + 100;
  return { log: true, count: entry.count, suppressed };
}

/** 測試用：重置彙總狀態。 */
export function resetCspReportAggregationForTest(): void {
  signatureCounts.clear();
  logWindowStart = 0;
  logsInWindow = 0;
  suppressedInWindow = 0;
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
    // 簽名含 disposition：Report-Only 時期記過的同簽名不可壓掉強制後的真違規。
    const { log, count, suppressed } = shouldLogCspReport(
      `${report.disposition ?? "unknown"}|${directive}|${blocked}`,
      Date.now()
    );
    if (suppressed > 0) {
      logger.warn("CSP_REPORT", "CSP violation logs suppressed by per-minute cap", {
        suppressedCount: suppressed,
      });
    }
    if (log) {
      logger.warn("CSP_REPORT", "CSP violation reported", {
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
