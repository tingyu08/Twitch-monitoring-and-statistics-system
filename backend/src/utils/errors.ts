/**
 * Application Error Classes
 *
 * 統一的錯誤處理類別，提供一致的錯誤格式和 HTTP 狀態碼映射
 */

/**
 * 基礎應用程式錯誤類別
 */
export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly isOperational: boolean;

  constructor(
    message: string,
    statusCode = 500,
    code = "INTERNAL_ERROR",
    isOperational = true
  ) {
    super(message);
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
 * 401 Unauthorized - 未授權
 */
export class UnauthorizedError extends AppError {
  constructor(message = "Unauthorized", code = "UNAUTHORIZED") {
    super(message, 401, code);
    this.name = "UnauthorizedError";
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
  constructor(message = "Twitch authorization expired. Please re-authenticate.") {
    super(message, "TWITCH_REAUTH_REQUIRED");
    this.name = "TwitchReauthRequiredError";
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

// 第 6 輪審查 HT：移除未使用的錯誤類別（Unauthorized/Conflict/
// Validation/RateLimit/ServiceUnavailable/GatewayTimeout/
// ExternalService/Database）、isAppError 與 ErrorResponse。
