import { STATUS_CODES } from "http";
import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { oauthRoutes, apiRoutes } from "./modules/auth/auth.routes";
import { streamerRoutes } from "./modules/streamer/streamer.routes";
import { viewerApiRoutes } from "./modules/viewer/viewer.routes";
import { normalizeRoutePath, performanceMonitor } from "./utils/performance-monitor";
import { performanceRoutes } from "./modules/admin/performance.routes";
import { healthRoutes } from "./modules/admin/health.routes";
import tokenManagementRoutes from "./modules/admin/token-management.routes";
import monitoringRoutes from "./routes/monitoring.routes";
import { eventSubRoutes } from "./routes/eventsub.routes";
import extensionRoutes from "./modules/extension/extension.routes";
import { requireAdmin, requireAuth } from "./modules/auth/auth.middleware";
import { noCache } from "./middlewares/cache-control.middleware";
import {
  createRateLimitStore,
  shouldSkipApiRateLimit,
  shouldSkipAuthRateLimit,
} from "./utils/rate-limit-store";
import { getApiRateLimitKey } from "./modules/auth/auth-rate-limit";
import { env } from "./config/env";
import { logger } from "./utils/logger";
import { AppError } from "./utils/errors";

// Rate limiting 設定
const isDev = process.env.NODE_ENV === "development";

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 分鐘
  max: isDev ? 1000 : 100, // 開發環境放寬限制，正式環境較嚴格
  message: { error: "Too many requests, please try again later." },
  standardHeaders: true, // 啟用標準 RateLimit-* headers
  legacyHeaders: false, // 停用舊版 X-RateLimit-* headers
  skip: (req) => shouldSkipApiRateLimit(req.path),
  // 第 5 輪審查 AI-1：已登入請求以 viewer session 計額度，避免 Vercel
  // rewrite / route handler 的共用 egress IP 讓所有使用者互相拖累。
  keyGenerator: getApiRateLimitKey,
  store: createRateLimitStore("rl:api:"),
});

// 認證相關端點使用更嚴格的限制
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 分鐘
  max: isDev ? 100 : 20, // 開發環境放寬限制，正式環境較嚴格
  message: {
    error: "Too many authentication attempts, please try again later.",
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => shouldSkipAuthRateLimit(req.path),
  store: createRateLimitStore("rl:auth:"),
});

const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || "1mb";

class App {
  public express: express.Application;

  constructor() {
    this.express = express();

    // Zeabur 等反向代理環境需要設定 trust proxy，
    // 否則 rate limiting 會拿不到正確的客戶端 IP。
    if (process.env.NODE_ENV === "production") {
      this.express.set("trust proxy", 1);
    }

    this.middleware();
    this.routes();
  }

  private middleware(): void {
    // 0. 安全性標頭中介層 (Helmet)
    // 第 6 輪審查 UB：後端只回 JSON/檔案下載、不回 HTML，CSP 收緊為 default-src 'none'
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
    // 第 2 輪審查 L4：origin 從 env.frontendUrl 讀（production 缺 FRONTEND_URL
    // 時 env.ts 已在啟動時 throw）；new URL(...).origin 正規化，避免尾斜線
    // 比對不到；localhost 只在非 production 出現。
    // 第 6 輪審查 DI：正規化移到 env.frontendOrigin，與 gateway/proxy/redirect 共用。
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
        allowedHeaders: ["Content-Type", "Authorization"],
      })
    );

    // 2. 先解析 Cookies，讓 rate limiter keyGenerator 與 requireAuth
    // 讀同一份 req.cookies（同名 cookie 重複時取捨一致）。
    this.express.use(cookieParser());

    // 3. Rate limiting，降低濫用與 DoS 風險
    this.express.use("/api", apiLimiter);
    this.express.use("/auth", authLimiter);

    // 4. 解析 JSON body，但保留 EventSub webhook 的 raw body 給 Twurple 驗證
    // 第 3 輪審查 L2：legacy /eventsub/callback 也要保留 raw body（router 層
    // 的 json({ verify }) 會把它存進 req.rawBody 供 HMAC 驗簽）；只跳過
    // /api/eventsub 時，全域解析器會先把 body 吃掉，router 層的解析器就
    // 不會再跑，rawBody 永遠是 undefined。
    this.express.use((req: Request, res: Response, next: NextFunction) => {
      if (
        req.path.startsWith("/api/eventsub") ||
        req.path === "/eventsub" ||
        req.path.startsWith("/eventsub/")
      ) {
        next();
      } else {
        express.json({ limit: JSON_BODY_LIMIT })(req, res, next);
      }
    });

    // 5. API 效能監控
    this.express.use(performanceMonitor.middleware());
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
      noCache, // QC：管理資料不可進瀏覽器快取（同 PS）
      performanceRoutes
    );

    // 受保護的 token 管理路由，僅限 ADMIN_TWITCH_USER_IDS 白名單內的使用者
    this.express.use(
      "/api/admin/tokens",
      requireAuth(["streamer"]),
      requireAdmin,
      noCache, // QC：管理資料不可進瀏覽器快取（同 PS）
      tokenManagementRoutes
    );

    // 健康檢查路由（提供給 UptimeRobot 等監控服務使用）
    this.express.use("/api/health", healthRoutes);

    // 條件啟用的監控 API
    // 只有在設定 ENABLE_MONITORING=true 時才開放。
    if (process.env.ENABLE_MONITORING === "true") {
      this.express.use(
        "/api/monitoring",
        requireAuth(["streamer"]),
        requireAdmin,
        noCache, // QE：管理資料不可進瀏覽器快取（同 PS/QC）
        monitoringRoutes
      );
    }

    // 第 6 輪審查 FW：移除 /api/sync 舊掛載點（前端已全走 /api/extension）
    this.express.use("/api/extension", extensionRoutes);

    // EventSub webhook 路由（Twitch 事件通知回呼）
    this.express.use("/eventsub", eventSubRoutes);

    // 根路由健康回應
    this.express.get("/", (_req, res) => {
      res.send("Streamer Backend is running!");
    });

    // Global error handler (must be registered last)
    this.express.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
      const error = err instanceof Error ? err : new Error("Unknown error");

      // 第 6 輪審查 BK N1：body-parser 等中介層丟出的 4xx（expose=true）要保留
      // 原狀態碼，不能一律變 500；payload 用固定訊息，不回傳 parser 細節。
      const errorProps = (typeof err === "object" && err !== null ? err : {}) as {
        status?: unknown;
        statusCode?: unknown;
        expose?: unknown;
        type?: unknown;
      };
      if (err instanceof URIError) {
        return res.status(400).json({ error: "Bad Request" });
      }
      const rawStatus = errorProps.status ?? errorProps.statusCode;
      const status = typeof rawStatus === "number" ? rawStatus : NaN;
      if (Number.isInteger(status) && status >= 400 && status < 500 && errorProps.expose === true) {
        if (status === 400 && errorProps.type === "entity.parse.failed") {
          return res.status(400).json({ error: "Invalid JSON" });
        }
        if (status === 413) {
          return res.status(413).json({ error: "Payload too large" });
        }
        // 其他 4xx 只回標準狀態文字，不帶 err.message。
        return res.status(status).json({ error: STATUS_CODES[status] ?? "Bad Request" });
      }

      // 第 6 輪審查 BK：AppError 子類是可預期的業務錯誤（isOperational），
      // 若經 next(err) 進到這裡，4xx 應保留原狀態碼與 code，不要變 500。
      if (err instanceof AppError && err.statusCode >= 400 && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }

      // 第 6 輪審查 ER：production log 不記原始 path（含 viewerId/channelId 與
      // query），改記正規化路徑（uuid / 數字 / ObjectId 段 → :id）。
      const logPath = normalizeRoutePath(req.originalUrl || req.path);
      logger.error("APP", `Unhandled error on ${req.method} ${logPath}`, error);

      // Ensure we don't leak details in production
      if (process.env.NODE_ENV === "development") {
        return res.status(500).json({
          error: "Internal Server Error",
          message: error.message,
          stack: error.stack,
        });
      }

      return res.status(500).json({ error: "Internal Server Error" });
    });
  }
}

export default new App().express;
