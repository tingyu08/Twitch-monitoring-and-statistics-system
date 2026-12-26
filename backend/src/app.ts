// WA（ARC-5）：env 必須最先載入，dotenv 與變數驗證才會在其他模組
// 於 import 時讀取環境變數之前完成。
import { env } from "./config/env";
import { readEnv } from "./config/env-schema";
import { STATUS_CODES } from "http";
import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { oauthRoutes, apiRoutes } from "./modules/auth/auth.routes";
import { streamerRoutes } from "./modules/streamer/streamer.routes";
import { viewerApiRoutes } from "./modules/viewer/viewer.routes";
import {
  normalizeRoutePath,
  performanceMonitor,
  startPerformanceSummaryLogging,
} from "./utils/performance-monitor";
import { requestIdMiddleware } from "./middlewares/request-id.middleware";
import { monitoringCompatRoutes, performanceRoutes } from "./modules/admin/performance.routes";
import { healthRoutes } from "./modules/admin/health.routes";
import tokenManagementRoutes from "./modules/admin/token-management.routes";
import clientErrorRoutes from "./routes/client-error.routes";
import cspReportRoutes from "./routes/csp-report.routes";
import { eventSubRoutes } from "./routes/eventsub.routes";
import extensionRoutes from "./modules/extension/extension.routes";
import { requireAdmin, requireAuth } from "./modules/auth/auth.middleware";
import { noCache } from "./middlewares/cache-control.middleware";
import { createCsrfOriginGuard } from "./middlewares/csrf.middleware";
import {
  createRateLimitStore,
  shouldSkipApiRateLimit,
  shouldSkipAuthRateLimit,
} from "./utils/rate-limit-store";
import { getApiRateLimitKey } from "./modules/auth/auth-rate-limit";
import { logger } from "./utils/logger";
import { AppError } from "./utils/errors";
import { rateLimitBody, sendError } from "./utils/error-response";

// VU（ERR-3）：Twurple EventSub 在 server 啟動後 10–15 秒才把
// /api/eventsub 路由掛上 app（server.ts 延遲初始化），排在建構時
// 註冊的 middleware 之後。JSON body 跳過與 JSON 404 都必須放行
// 此前綴，否則 webhook 全被攔下。共用同一常數避免兩處漂移。
const EVENTSUB_PATH_PREFIX = "/api/eventsub";

// VU（ERR-3）：exposed 4xx 的 code 由狀態文字轉 SCREAMING_SNAKE
//（如 I'm a Teapot → IM_A_TEAPOT）。抽出函式避免 error handler
// 複雜度超標。
function errorCodeFromStatusText(statusText: string): string {
  const code = statusText
    .toUpperCase()
    .replace(/['’]/g, "")
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return code || "BAD_REQUEST";
}

// Rate limiting 設定
const isDev = process.env.NODE_ENV === "development";

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 分鐘
  max: isDev ? 1000 : 100, // 開發環境放寬限制，正式環境較嚴格
  message: rateLimitBody("Too many requests, please try again later."),
  standardHeaders: true, // 啟用標準 RateLimit-* headers
  legacyHeaders: false, // 停用舊版 X-RateLimit-* headers
  skip: (req) => shouldSkipApiRateLimit(req.path),
  // 已登入請求以 viewer session 計額度，避免 Vercel
  // rewrite / route handler 的共用 egress IP 讓所有使用者互相拖累。
  keyGenerator: getApiRateLimitKey,
  store: createRateLimitStore("rl:api:"),
});

// 認證相關端點使用更嚴格的限制
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 分鐘
  max: isDev ? 100 : 20, // 開發環境放寬限制，正式環境較嚴格
  message: rateLimitBody("Too many authentication attempts, please try again later."),
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => shouldSkipAuthRateLimit(req.path),
  store: createRateLimitStore("rl:auth:"),
});

const JSON_BODY_LIMIT = readEnv("JSON_BODY_LIMIT");

class App {
  public express: express.Application;

  constructor() {
    this.express = express();

    // 反向代理環境需要設定 trust proxy，
    // 否則 rate limiting 會拿不到正確的客戶端 IP。
    if (process.env.NODE_ENV === "production") {
      this.express.set("trust proxy", 1);
    }

    this.middleware();
    this.routes();
  }

  private middleware(): void {
    // AEJ（#64）：request id 最先掛，後續所有回應（含 429/404/500）
    // 都帶 X-Request-Id，log 以 context 關聯。
    this.express.use(requestIdMiddleware);

    // AEJ（#9/#64）：效能監控移到 rate limit 與 JSON parser 之前，
    // 429/400/413 也進錯誤率統計（OPTIONS 在 monitor 內排除）。
    this.express.use(performanceMonitor.middleware());
    startPerformanceSummaryLogging();

    // 0. 安全性標頭中介層 (Helmet)
    // 後端只回 JSON/檔案下載、不回 HTML，CSP 收緊為 default-src 'none'
    // （頁面 CSP 由前端 next.config 負責，兩者互不影響）。
    this.express.use(
      helmet({
        crossOriginResourcePolicy: { policy: "cross-origin" },
        contentSecurityPolicy: {
          directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
        },
      })
    );

    // 1. 先設定 CORS，再進入後續 Rate Limiting 與 API 處理
    // 讓瀏覽器預檢與跨網域請求都能拿到正確的 CORS headers。
    // origin 從 env.frontendUrl 讀（production 缺 FRONTEND_URL
    // 時 env.ts 已在啟動時 throw）；new URL(...).origin 正規化，避免尾斜線
    // 比對不到；localhost 只在非 production 出現。
    // 正規化移到 env.frontendOrigin，與 gateway/proxy/redirect 共用。
    const frontendOrigin = env.frontendOrigin;
    const corsOrigins =
      process.env.NODE_ENV === "production"
        ? [frontendOrigin]
        : [frontendOrigin, "http://localhost:3000", "http://127.0.0.1:3000"];
    this.express.use(
      cors({
        origin: corsOrigins,
        credentials: true,
        methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"],
        // AEJ（#64）：允許前端透傳 X-Request-Id，並讓瀏覽器讀得到回應標頭。
        allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id"],
        exposedHeaders: ["X-Request-Id"],
      })
    );

    // 2. 先解析 Cookies，讓 rate limiter keyGenerator 與 requireAuth
    // 讀同一份 req.cookies（同名 cookie 重複時取捨一致）。
    this.express.use(cookieParser());

    // 2.1 CSRF Origin 檢查（AEL #36）：SameSite=Lax 之外再擋跨 origin
    // 帶登入 cookie 的狀態改變請求；allowlist 與 CORS 同一份。掛在
    // rate limiter 之前，攻擊請求不消耗受害者的限流額度。
    this.express.use(createCsrfOriginGuard(corsOrigins));

    // 2.5 前端 render 錯誤回報（VV ERR-1）：自帶專屬 limiter 與 16kb
    // JSON parser，須掛在全域 apiLimiter 與全域 parser 之前，才不吃
    // 共用 API 額度、也不先被 1mb parser 解析；cookieParser 之後
    // 讓其 keyGenerator 能讀 viewer session 分桶。
    this.express.use("/api/client-error", clientErrorRoutes);
    // 2.6 CSP 違規報告（AEY #22）：同 client-error 的掛載理由；
    // Report-Only 的 report-uri 經前端 rewrite 進來。
    this.express.use("/api/csp-report", cspReportRoutes);

    // 3. Rate limiting，降低濫用與 DoS 風險
    this.express.use("/api", apiLimiter);
    this.express.use("/auth", authLimiter);

    // 4. 解析 JSON body，但保留 EventSub webhook 的 raw body 給 Twurple 驗證
    // （舊版 /eventsub/callback 已刪，只需跳過 Twurple 的 /api/eventsub，
    // 否則全域解析器先吃掉 body，Twurple 無法驗簽。）
    this.express.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith(EVENTSUB_PATH_PREFIX)) {
        next();
      } else {
        express.json({ limit: JSON_BODY_LIMIT })(req, res, next);
      }
    });
  }

  private routes(): void {
    // OAuth 相關路由，例如 /auth/twitch/login、/auth/twitch/callback
    this.express.use("/auth/twitch", oauthRoutes);

    // API 認證路由，例如 /api/auth/me、/api/auth/logout
    this.express.use("/api/auth", apiRoutes);
    this.express.use("/api/viewer", viewerApiRoutes);
    this.express.use("/api/streamer", streamerRoutes);

    // 受保護的效能監控路由，僅限 ADMIN_TWITCH_USER_IDS 白名單內的使用者
    this.express.use(
      "/api/admin/performance",
      requireAuth(["streamer"]),
      requireAdmin,
      noCache, // 管理資料不可進瀏覽器快取
      performanceRoutes
    );

    // 受保護的 token 管理路由，僅限 ADMIN_TWITCH_USER_IDS 白名單內的使用者
    this.express.use(
      "/api/admin/tokens",
      requireAuth(["streamer"]),
      requireAdmin,
      noCache, // 管理資料不可進瀏覽器快取
      tokenManagementRoutes
    );

    // 健康檢查路由（提供給 UptimeRobot 等監控服務使用）
    this.express.use("/api/health", healthRoutes);

    // 舊 /api/monitoring 相容轉址（WI/ARC-7：實作已併入 admin
    // performance，舊路徑只轉址）。只有 ENABLE_MONITORING=true 時開放。
    if (readEnv("ENABLE_MONITORING")) {
      this.express.use(
        "/api/monitoring",
        requireAuth(["streamer"]),
        requireAdmin,
        noCache, // 管理資料不可進瀏覽器快取（同 PS/QC）
        monitoringCompatRoutes
      );
    }

    // 移除 /api/sync 舊掛載點（前端已全走 /api/extension）
    this.express.use("/api/extension", extensionRoutes);

    // EventSub webhook 路由（Twitch 事件通知回呼）
    this.express.use("/eventsub", eventSubRoutes);

    // 根路由健康回應
    this.express.get("/", (_req, res) => {
      res.send("Streamer Backend is running!");
    });

    // VU（ERR-3）：JSON 404。以前未知路徑走 Express 預設 HTML 404，
    // API 客戶端拿到無法解析的內容。/api/eventsub 必須 next() 放行：
    // Twurple 路由是啟動後才掛上的，排在此 handler 之後（見上方常數）。
    this.express.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith(EVENTSUB_PATH_PREFIX)) {
        next();
        return;
      }
      sendError(res, 404, "NOT_FOUND", "Not Found");
    });

    // Global error handler (must be registered last)
    this.express.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
      const error = err instanceof Error ? err : new Error("Unknown error");

      // body-parser 等中介層丟出的 4xx（expose=true）要保留
      // 原狀態碼，不能一律變 500；payload 用固定訊息，不回傳 parser 細節。
      const errorProps = (typeof err === "object" && err !== null ? err : {}) as {
        status?: unknown;
        statusCode?: unknown;
        expose?: unknown;
        type?: unknown;
      };
      if (err instanceof URIError) {
        return sendError(res, 400, "BAD_REQUEST", "Bad Request");
      }
      const rawStatus = errorProps.status ?? errorProps.statusCode;
      const status = typeof rawStatus === "number" ? rawStatus : NaN;
      if (Number.isInteger(status) && status >= 400 && status < 500 && errorProps.expose === true) {
        if (status === 400 && errorProps.type === "entity.parse.failed") {
          return sendError(res, 400, "INVALID_JSON", "Invalid JSON");
        }
        if (status === 413) {
          return sendError(res, 413, "PAYLOAD_TOO_LARGE", "Payload too large");
        }
        // 其他 4xx 只回標準狀態文字，不帶 err.message。
        const statusText = STATUS_CODES[status] ?? "Bad Request";
        return sendError(res, status, errorCodeFromStatusText(statusText), statusText);
      }

      // AppError 子類是可預期的業務錯誤（isOperational），
      // 若經 next(err) 進到這裡，4xx 應保留原狀態碼與 code，不要變 500。
      if (err instanceof AppError && err.statusCode >= 400 && err.statusCode < 500) {
        return sendError(res, err.statusCode, err.code, err.message);
      }

      // production log 不記原始 path（含 viewerId/channelId 與
      // query），改記正規化路徑（uuid / 數字 / ObjectId 段 → :id）。
      const logPath = normalizeRoutePath(req.originalUrl || req.path);
      logger.error("APP", `Unhandled error on ${req.method} ${logPath}`, error);

      // Ensure we don't leak details in production
      if (process.env.NODE_ENV === "development") {
        return res.status(500).json({
          error: "Internal Server Error",
          code: "INTERNAL_ERROR",
          message: error.message,
          stack: error.stack,
        });
      }

      return sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
    });
  }
}

export default new App().express;
