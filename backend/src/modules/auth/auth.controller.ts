import type { ParamsDictionary } from "express-serve-static-core";
import { Request, Response } from "express";
import type { ExchangeDto } from "./auth.schema";
import crypto from "crypto";
import axios from "axios";
import { handleStreamerTwitchCallback, LoginAccountStateError } from "./auth.service";
import {
  parseTwitchLoginMode,
  TwitchOAuthClient,
  twitchScopesForMode,
} from "../../utils/twitch-oauth.client";
import {
  SOCKET_TOKEN_EXPIRES_IN_SECONDS,
  signAccessToken,
  signRefreshToken,
  signSocketToken,
  verifyRefreshToken,
} from "../../utils/jwt.utils";
import { env } from "../../config/env";
import { sendError } from "../../utils/error-response";
import { authLogger } from "../../utils/logger";
import {
  getViewerAuthSnapshotById,
  invalidateViewerAuthSnapshot,
} from "../../services/viewer-auth-snapshot.service";
import { rotateRefreshTokenFamily } from "../../services/refresh-token-family.service";
import { webSocketGateway } from "../../services/websocket.gateway";
import { getRecordField, getStringField } from "../../utils/request-values";
import { TimeoutError } from "../../utils/timeout.utils";

const STREAMER_STATE_COOKIE = "twitch_auth_state";

// callback 的 error / error_description 是未驗證的 query，
// 原樣寫 log 可注入 CR/LF 偽造 log 行，原樣拼進 redirect 也可夾帶額外 query。
// error 只接受 OAuth 標準錯誤碼白名單，其餘一律歸為 unknown_error。
const OAUTH_CALLBACK_ERROR_CODES = new Set([
  "access_denied",
  "invalid_request",
  "invalid_scope",
  "redirect_mismatch",
  "server_error",
  "temporarily_unavailable",
  "unauthorized_client",
  "unsupported_response_type",
]);
const OAUTH_ERROR_DESCRIPTION_MAX_LENGTH = 200;
// C0/C1 控制字元與 Unicode 行分隔符，log 中會被當成換行
const OAUTH_LOG_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

function normalizeOAuthCallbackError(value: unknown): string {
  return typeof value === "string" && OAUTH_CALLBACK_ERROR_CODES.has(value)
    ? value
    : "unknown_error";
}

function sanitizeOAuthErrorDescription(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  return value.replace(OAUTH_LOG_CONTROL_CHARS, " ").slice(0, OAUTH_ERROR_DESCRIPTION_MAX_LENGTH);
}

function normalizeUri(value: string): string {
  try {
    return new URL(value).toString();
  } catch {
    return value.trim();
  }
}

function isAllowedRedirectUri(redirectUri?: string): boolean {
  if (!redirectUri) return true;

  const configured = (process.env.TWITCH_ALLOWED_REDIRECT_URIS || "")
    .split(",")
    .map((uri) => uri.trim())
    .filter((uri) => uri.length > 0);

  const allowed = new Set(
    [env.twitchRedirectUri, env.twitchViewerRedirectUri, ...configured].map((uri) =>
      normalizeUri(uri)
    )
  );

  return allowed.has(normalizeUri(redirectUri));
}

export const AUTH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: env.nodeEnv === "production",
  // 使用 "lax" 而非 "none"，避免 third-party cookie 阻擋問題
  // OAuth callback 是 top-level navigation，"lax" 完全支援
  sameSite: "lax" as const,
  path: "/",
};

function setAuthCookies(res: Response, accessToken: string, refreshToken: string) {
  res.cookie("auth_token", accessToken, {
    ...AUTH_COOKIE_OPTIONS,
    maxAge: 60 * 60 * 1000, // 1h
  });

  res.cookie("refresh_token", refreshToken, {
    ...AUTH_COOKIE_OPTIONS,
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7d
  });
}

export function clearAuthCookies(res: Response) {
  // 跨域環境下需要手動設置 Set-Cookie 標頭來確保 Cookie 被清除
  // 使用 res.cookie 並確保所有選項與設置時完全一致
  const isProduction = env.nodeEnv === "production";

  // 選項必須與設置時相同
  const expireOptions = {
    httpOnly: true,
    secure: isProduction,
    sameSite: "lax" as const,
    path: "/",
    maxAge: -1, // 負數表示立即刪除
  };

  // 設置空值並過期
  res.cookie("auth_token", "deleted", expireOptions);
  res.cookie("refresh_token", "deleted", expireOptions);
}

// exchange 的錯誤分類與回應由 catch 原樣抽出（complexity 豁免），
// 錯誤 code 與 log 順序不變。
function isInvalidGrantError(
  error: unknown,
  statusCode: number | undefined,
  twitchResponse: unknown
): boolean {
  const requestUrl = axios.isAxiosError(error) ? error.config?.url : undefined;
  const twitchMessage =
    twitchResponse && typeof twitchResponse === "object"
      ? (twitchResponse as { message?: unknown }).message
      : undefined;
  return (
    statusCode === 400 &&
    typeof requestUrl === "string" &&
    requestUrl.includes("/oauth2/token") &&
    typeof twitchMessage === "string" &&
    /invalid authorization code/i.test(twitchMessage)
  );
}

function handleExchangeError(
  res: Response,
  error: unknown,
  code: string | undefined,
  redirectUri: string | undefined
) {
  const errorMessage = error instanceof Error ? error.message : "Unknown error";
  const statusCode = axios.isAxiosError(error) ? error.response?.status : undefined;
  const errorCode = axios.isAxiosError(error) ? error.code : undefined;
  const twitchResponse: unknown = axios.isAxiosError(error) ? error.response?.data : undefined;
  // deadline 到期丟的是 TimeoutError（非 axios、訊息不含 timeout），
  // 與 axios 逾時同屬上游逾時，回 504 而非 500。
  const isTimeout =
    error instanceof TimeoutError ||
    (axios.isAxiosError(error) &&
      (error.code === "ECONNABORTED" ||
        error.code === "ETIMEDOUT" ||
        errorMessage.toLowerCase().includes("timeout")));

  const logContext = {
    errorMessage,
    statusCode,
    errorCode,
    requestRedirectUri: redirectUri || env.twitchRedirectUri,
    codeLength: code?.length,
    twitchResponse,
  };

  // Twitch 回 code 無效（過期、已使用、重複送出），
  // 是使用者端可重試的情況，不是伺服器錯誤：回 400 INVALID_GRANT 讓前端提示重新
  // 登入，log 降為 warn。
  // 只有 token 端點回 400 且 message 為 "Invalid authorization code"
  // 才是 code 無效；redirect_uri 不一致、client_id 無效、userinfo 401 等設定錯誤
  // 維持 error log + 500，避免被誤導成 code 過期而讓維運看不到。
  const isInvalidGrant = isInvalidGrantError(error, statusCode, twitchResponse);

  if (isInvalidGrant) {
    authLogger.warn("Twitch Exchange Invalid Grant", logContext);
    // INVALID_GRANT 不可改名：前端 callback route 靠它分流
    return sendError(res, 400, "INVALID_GRANT", "Authorization code is invalid or expired");
  }

  // 登入與刪帳競態，帳號狀態在登入途中改變。
  // 不是伺服器錯誤，回 409 讓前端提示重新登入（重新授權會建新列）。
  if (error instanceof LoginAccountStateError) {
    authLogger.warn("Twitch Exchange Account State Changed", logContext);
    return sendError(
      res,
      409,
      error.code,
      "Account state changed during login, please sign in again"
    );
  }

  authLogger.error("Twitch Exchange Error", logContext);

  if (isTimeout) {
    return sendError(res, 504, "AUTH_EXCHANGE_TIMEOUT", "Token exchange timeout, please retry");
  }

  return sendError(res, 500, "AUTH_EXCHANGE_FAILED", "Token exchange failed");
}

export class AuthController {
  private twitchClient: TwitchOAuthClient;

  constructor(client?: TwitchOAuthClient) {
    this.twitchClient = client || new TwitchOAuthClient();
  }

  // 登入：產生 State 並導向 Twitch
  public login = async (req: Request, res: Response) => {
    try {
      // 1. 產生隨機 State
      const state = crypto.randomBytes(16).toString("hex");

      // 2. 將 State 存入 HTTP-only Cookie (設定 5 分鐘過期)
      res.cookie(STREAMER_STATE_COOKIE, state, {
        ...AUTH_COOKIE_OPTIONS,
        maxAge: 5 * 60 * 1000,
      });

      // 3. 取得帶有 State 的授權 URL：scope 依 mode 請求，預設
      // viewer 最小權限；跨站導航一律降 viewer，防外部連結誘導
      // 授權高權限（與前端登入路由同一規則）。
      const mode =
        req.headers?.["sec-fetch-site"] === "cross-site"
          ? "viewer"
          : parseTwitchLoginMode(req.query?.mode);
      const authUrl = this.twitchClient.getOAuthUrl(state, {
        redirectUri: env.twitchRedirectUri,
        scopes: twitchScopesForMode(mode),
      });

      // 4. 導向
      res.redirect(authUrl);
    } catch (error) {
      authLogger.error("Login Redirect Error:", error);
      sendError(res, 500, "INTERNAL_ERROR", "Internal Server Error");
    }
  };

  // Callback：驗證 State 並處理登入（含超時保護）
  public twitchCallback = async (req: Request, res: Response) => {
    const startTime = Date.now();

    try {
      // 確保將 query 參數視為字串處理
      const code = typeof req.query.code === "string" ? req.query.code : undefined;
      const state = typeof req.query.state === "string" ? req.query.state : undefined;
      const error = req.query.error;

      // 0. 處理 Twitch 回傳的錯誤 (例如使用者拒絕)
      if (error) {
        // error 走白名單、description 去控制字元並截短，redirect 編碼
        const reason = normalizeOAuthCallbackError(error);
        const description = sanitizeOAuthErrorDescription(req.query.error_description);
        authLogger.warn(`Twitch Auth Error: ${reason} - ${description}`);
        // redirect 用正規化 origin，FRONTEND_URL 帶尾斜線時不產生雙斜線。
        return res.redirect(
          `${env.frontendOrigin}/auth/error?reason=${encodeURIComponent(reason)}`
        );
      }

      // 1. 驗證 State (CSRF 防護)
      const storedState = getStringField(req.cookies, STREAMER_STATE_COOKIE);
      if (!state || !storedState || state !== storedState) {
        authLogger.error("CSRF State Mismatch");
        return sendError(res, 403, "AUTH_STATE_INVALID", "Invalid state parameter (CSRF detected)");
      }

      res.clearCookie(STREAMER_STATE_COOKIE);

      if (!code) {
        return sendError(res, 400, "AUTH_CODE_MISSING", "Authorization code missing");
      }

      authLogger.info("Auth", "Starting OAuth callback processing...");

      // 臨時移除超時限制來診斷問題
      const { accessToken, refreshToken } = await handleStreamerTwitchCallback(code);

      setAuthCookies(res, accessToken, refreshToken);

      const totalTime = Date.now() - startTime;
      authLogger.info("Auth", `OAuth callback completed in ${totalTime}ms`);

      res.redirect(`${env.frontendOrigin}/dashboard/viewer`);
    } catch (error) {
      const totalTime = Date.now() - startTime;
      // Security Fix: 避免日誌洩漏敏感資訊（如 tokens、密碼）
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      const errorName = error instanceof Error ? error.name : "UnknownError";
      const errorStack = error instanceof Error ? error.stack : undefined;
      authLogger.error("Twitch Callback Error", {
        errorName,
        errorMessage,
        errorStack,
        duration: totalTime,
      });

      res.redirect(`${env.frontendOrigin}/auth/error?reason=internal_error`);
    }
  };

  // Exchange code for tokens (BFF callback)
  public exchange = async (req: Request<ParamsDictionary, unknown, ExchangeDto>, res: Response) => {
    const code = getStringField(req.body, "code");
    const redirectUri = getStringField(req.body, "redirectUri");
    const state = getStringField(req.body, "state");

    try {
      if (!code) {
        return sendError(res, 400, "AUTH_CODE_MISSING", "Authorization code missing");
      }

      // 先判 cookie 存在再判型別——cookie-parser 把 j: 開頭值解成
      // 物件時也要走比對失敗 403，不可因非字串當沒帶跳過 CSRF 檢查。
      const hasStoredState = getRecordField(req.cookies, STREAMER_STATE_COOKIE) !== undefined;
      const storedState = getStringField(req.cookies, STREAMER_STATE_COOKIE);
      if (hasStoredState) {
        if (!state || state !== storedState) {
          return sendError(
            res,
            403,
            "AUTH_STATE_INVALID",
            "Invalid state parameter (CSRF detected)"
          );
        }
        res.clearCookie(STREAMER_STATE_COOKIE);
      }

      if (!isAllowedRedirectUri(redirectUri)) {
        return sendError(res, 400, "AUTH_REDIRECT_URI_INVALID", "Invalid redirectUri");
      }

      // 使用前端傳來的 redirectUri（因為 Twitch 要求必須與授權時相同）
      // 如果沒傳則使用後端預設值（向後相容）
      const { accessToken, refreshToken } = await handleStreamerTwitchCallback(code, redirectUri);
      // token 回應 no-store（同 /socket-token）
      res.setHeader("Cache-Control", "no-store");
      return res.json({ accessToken, refreshToken });
    } catch (error) {
      return handleExchangeError(res, error, code, redirectUri);
    }
  };

  public refresh = async (req: Request, res: Response) => {
    const refreshToken = getStringField(req.cookies, "refresh_token");
    if (!refreshToken) {
      return sendError(res, 401, "AUTH_REFRESH_TOKEN_MISSING", "Missing refresh token");
    }

    try {
      const payload = verifyRefreshToken(refreshToken);
      if (!payload) {
        return sendError(res, 401, "AUTH_REFRESH_TOKEN_INVALID", "Invalid refresh token");
      }

      // refresh 一律輪換。舊版 token（無 fid/gen）
      // 直接拒絕——接受升級等於讓部署前外洩的 cookie 能建獨立 family
      // 無限續期；代價是部署後全員重新登入一次。
      if (
        !payload.viewerId ||
        typeof payload.tokenVersion !== "number" ||
        typeof payload.fid !== "string" ||
        typeof payload.gen !== "number"
      ) {
        clearAuthCookies(res);
        return sendError(res, 401, "AUTH_TOKEN_INVALIDATED", "Token has been invalidated");
      }

      // tokenVersion/匿名化/過期都在輪換 SQL 內以 DB 為準比對，
      // 不走 60 秒 snapshot 快取。DB 失敗走 catch 回 500 且不清 cookie，
      // 前端可重試。
      const outcome = await rotateRefreshTokenFamily({
        fid: payload.fid,
        gen: payload.gen,
        viewerId: payload.viewerId,
        tokenVersion: payload.tokenVersion,
      });

      if (outcome.kind === "invalid" || outcome.kind === "reuse") {
        if (outcome.kind === "reuse" && outcome.bumped) {
          invalidateViewerAuthSnapshot(payload.viewerId, outcome.twitchUserId);
          try {
            webSocketGateway.disconnectViewerSockets(payload.viewerId);
          } catch (err) {
            authLogger.warn("Failed to disconnect viewer sockets on refresh reuse", {
              errorName: err instanceof Error ? err.name : "UnknownError",
            });
          }
        }
        clearAuthCookies(res);
        return sendError(res, 401, "AUTH_TOKEN_INVALIDATED", "Token has been invalidated");
      }

      // Strip registered claims from the decoded token: jsonwebtoken refuses to sign a payload
      // that already has `exp` when `expiresIn` is also passed.
      const {
        tokenType: _tokenType,
        iat: _iat,
        exp: _exp,
        nbf: _nbf,
        fid: _fid,
        gen: _gen,
        ...rest
      } = payload;
      const newAccess = signAccessToken(rest);
      const newRefresh = signRefreshToken({ ...rest, fid: payload.fid, gen: outcome.gen });
      setAuthCookies(res, newAccess, newRefresh);
      return res.json({ message: "refreshed" });
    } catch (error) {
      // 避免日誌洩漏敏感資訊（不記錄 token 內容）
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      const errorName = error instanceof Error ? error.name : "UnknownError";
      authLogger.error("Token Refresh Error", { errorName, errorMessage });
      return sendError(res, 500, "AUTH_REFRESH_FAILED", "Failed to refresh token");
    }
  };

  // 簽發 WebSocket 專用短效 token。前端 socket 直接連
  // 後端、HttpOnly cookie 到不了 handshake，所以 socket 連線時用這個
  // token 做 auth（每次重連都重新取一個；效期只有 60 秒）。
  // 仿 getExtensionTokenHandler 的嚴格比對：登出後 tokenVersion 已遞增，
  // 舊的 access token 不得再換發 socket token。no-store：token 不可被快取。
  public getSocketToken = async (req: Request, res: Response) => {
    try {
      const viewerId = (req as { user?: { viewerId?: string } }).user?.viewerId;
      if (!viewerId) {
        return sendError(res, 401, "UNAUTHORIZED", "Not authenticated");
      }

      const viewer = await getViewerAuthSnapshotById(viewerId);
      if (!viewer) {
        return sendError(res, 401, "AUTH_USER_NOT_FOUND", "Viewer not found");
      }

      const tokenVersion = (req as { user?: { tokenVersion?: number } }).user?.tokenVersion;
      if (tokenVersion !== viewer.tokenVersion) {
        return sendError(res, 401, "AUTH_TOKEN_INVALIDATED", "Token has been invalidated");
      }

      const socketToken = signSocketToken(viewerId, viewer.tokenVersion);
      res.set("Cache-Control", "no-store");
      return res.json({
        token: socketToken,
        expiresIn: SOCKET_TOKEN_EXPIRES_IN_SECONDS,
      });
    } catch (error) {
      authLogger.error("Socket Token Error", error);
      return sendError(res, 500, "AUTH_SOCKET_TOKEN_FAILED", "Failed to issue socket token");
    }
  };
}
