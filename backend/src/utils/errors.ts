/**
 * Application Error Classes
 *
 * 統一的錯誤處理類別，提供一致的錯誤格式和 HTTP 狀態碼映射
 */

/**
 * 基礎應用程式錯誤類別
 */
export class AppError extends Error {
  public readonly cause?: unknown;
  public readonly statusCode: number;
  public readonly code: string;
  public readonly isOperational: boolean;

  constructor(
    message: string,
    statusCode = 500,
    code = "INTERNAL_ERROR",
    isOperational = true,
    // AET（#71）：保留原始錯誤供 log 追因（如上游 ECONNRESET）。
    options?: { cause?: unknown }
  ) {
    super(message);
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.isOperational = isOperational; // 可預期的錯誤 vs 程式 bug
    Error.captureStackTrace(this, this.constructor);
  }
}

/**
 * 400 Bad Request - 請求參數錯誤
 */
export class BadRequestError extends AppError {
  constructor(message = "Bad Request", code = "BAD_REQUEST") {
    super(message, 400, code);
    this.name = "BadRequestError";
  }
}

/**
 * 403 Forbidden - 禁止存取
 */
export class ForbiddenError extends AppError {
  constructor(message = "Forbidden", code = "FORBIDDEN") {
    super(message, 403, code);
    this.name = "ForbiddenError";
  }
}

/**
 * 403 - 實況主的 Twitch 授權失效（無有效 token、refresh token 已死、
 * Twitch 仍回 401），需要重新登入 Twitch。
 * 第 6 輪審查 CP N2：settings 端點以此錯誤回 403 + TWITCH_REAUTH_REQUIRED，
 * 與 app session 的 401 區分。
 */
export class TwitchReauthRequiredError extends ForbiddenError {
  // VK（ERR-5）：佇列以 retryable === false 判斷不可重試（見
  // non-retryable-error.ts）。原本以 NonRetryableError 丟出的路徑傳
  // false 維持不重試；原本一般 Error 的路徑不傳，行為不變。
  public readonly retryable?: boolean;

  constructor(
    message = "Twitch authorization expired. Please re-authenticate.",
    retryable?: boolean
  ) {
    super(message, "TWITCH_REAUTH_REQUIRED");
    this.name = "TwitchReauthRequiredError";
    this.retryable = retryable;
  }
}

/**
 * 403 - Twitch refresh token 本身已失效（400/401），需重新授權。
 * 第 6 輪審查 VK（ERR-5）：取代以錯誤文案子字串判斷 token 是否已死，
 * 改文案不再改變行為。訊息維持原文，log 與既有斷言不受影響。
 */
export class RefreshTokenInvalidError extends AppError {
  constructor(message = "Refresh token is invalid or expired. User needs to re-authenticate.") {
    super(message, 403, "REFRESH_TOKEN_INVALID");
    this.name = "RefreshTokenInvalidError";
  }
}

/**
 * 403 - token 列已被管理員手動標 REVOKED（第 6 輪審查 AAR）。
 * 與 RefreshTokenInvalidError 分開：refresh token 本身未必已死，
 * 是本地狀態禁止再刷新/復活；呼叫端據此回 revoked/重新授權，
 * 不可當 transient 重試、也不可標 INVALID 蓋掉手動狀態。
 */
export class TokenRevokedError extends AppError {
  constructor(message = "Token has been revoked. User needs to re-authenticate.") {
    super(message, 403, "TOKEN_REVOKED");
    this.name = "TokenRevokedError";
  }
}

/**
 * 403 - 頻道未達 Affiliate/Partner，Twitch 拒絕訂閱資料存取。
 * 第 6 輪審查 VK（ERR-5）：取代 controller 以 "Permission" 子字串判斷；
 * retryable=false 維持原本 NonRetryableError 的佇列不重試行為。
 */
export class TwitchPermissionDeniedError extends ForbiddenError {
  public readonly retryable = false;

  constructor(message = "Permission denied - requires Affiliate/Partner status") {
    super(message, "TWITCH_PERMISSION_DENIED");
    this.name = "TwitchPermissionDeniedError";
  }
}

/**
 * 507 - 訂閱者數量超過同步上限。
 * 第 6 輪審查 VK（ERR-5）：取代以 "SUBSCRIPTION_LIMIT_EXCEEDED" 前綴
 * 子字串判斷；details 供 controller 回應，retryable=false 維持原本
 * NonRetryableError 的佇列不重試行為。
 */
export class SubscriptionLimitExceededError extends AppError {
  public readonly retryable = false;
  public readonly details: string;

  constructor(message: string, details?: string) {
    super(message, 507, "SUBSCRIPTION_LIMIT_EXCEEDED");
    this.name = "SubscriptionLimitExceededError";
    this.details = details ?? message.replace("SUBSCRIPTION_LIMIT_EXCEEDED: ", "");
  }
}

/**
 * 404 Not Found - 資源不存在
 */
export class NotFoundError extends AppError {
  constructor(message = "Not Found", code = "NOT_FOUND") {
    super(message, 404, code);
    this.name = "NotFoundError";
  }
}

/**
 * 409 Conflict - 資源衝突
 */

/**
 * AET（rescore-2 #70）：viewer BFF 聚合逾時。取代以
 * err.message === "BFF_TIMEOUT" 判斷流程；controller 以 instanceof
 * 回 504 + GATEWAY_TIMEOUT。
 */
export class BffTimeoutError extends AppError {
  constructor(message = "BFF query timed out") {
    super(message, 504, "GATEWAY_TIMEOUT");
    this.name = "BffTimeoutError";
  }
}

/**
 * AET（#70）：viewer BFF 主統計失敗。取代 message ===
 * "CHANNEL_STATS_UNAVAILABLE"；controller 以 instanceof 回
 * 503 + SERVICE_UNAVAILABLE（不可用 200+null 覆寫前端好資料）。
 */
export class ChannelStatsUnavailableError extends AppError {
  constructor(message = "Channel stats unavailable") {
    super(message, 503, "SERVICE_UNAVAILABLE");
    this.name = "ChannelStatsUnavailableError";
  }
}

/**
 * AET（rescore-2 #71）：Twitch Helix 上游失敗。依上游狀態映射：
 * 429 → 429 + TWITCH_RATE_LIMITED（retryAfterMs 供 Retry-After），
 * 其餘（5xx/403/其他 4xx/網路/逾時）→ 502 + TWITCH_UPSTREAM_UNAVAILABLE。
 * 本站 DB/解密等內部錯誤不包此型別，維持 500。
 */
export class TwitchUpstreamError extends AppError {
  public readonly upstreamStatus?: number;
  public readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: { upstreamStatus?: number; retryAfterMs?: number; cause?: unknown } = {}
  ) {
    const rateLimited = options.upstreamStatus === 429;
    super(
      message,
      rateLimited ? 429 : 502,
      rateLimited ? "TWITCH_RATE_LIMITED" : "TWITCH_UPSTREAM_UNAVAILABLE",
      true,
      { cause: options.cause }
    );
    this.name = "TwitchUpstreamError";
    this.upstreamStatus = options.upstreamStatus;
    this.retryAfterMs = options.retryAfterMs;
  }
}

// 第 6 輪審查 HT：移除未使用的錯誤類別（Unauthorized/Conflict/
// Validation/RateLimit/ServiceUnavailable/GatewayTimeout/
// ExternalService/Database）、isAppError 與 ErrorResponse。
