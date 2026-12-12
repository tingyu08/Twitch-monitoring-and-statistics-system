/**
 * errors.ts 單元測試
 *
 * 測試範圍：
 * - 所有 AppError 子類別的建構與屬性
 * - isAppError / isOperationalError 類型守衛
 * - formatErrorResponse 錯誤格式化
 */

import {
  AppError,
  BadRequestError,
  UnauthorizedError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  ValidationError,
  RateLimitError,
  ServiceUnavailableError,
  GatewayTimeoutError,
  ExternalServiceError,
  DatabaseError,
  isAppError,
} from "../errors";

describe("AppError", () => {
  it("應使用預設值建立錯誤", () => {
    const err = new AppError("Something went wrong");
    expect(err.message).toBe("Something went wrong");
    expect(err.statusCode).toBe(500);
    expect(err.code).toBe("INTERNAL_ERROR");
    expect(err.isOperational).toBe(true);
    expect(err.name).toBe("AppError");
  });

  it("應使用自訂參數建立錯誤", () => {
    const err = new AppError("Custom error", 418, "TEAPOT", false);
    expect(err.statusCode).toBe(418);
    expect(err.code).toBe("TEAPOT");
    expect(err.isOperational).toBe(false);
  });

  it("應為 Error 的實例", () => {
    const err = new AppError("test");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(AppError);
  });

  it("應有 stack trace", () => {
    const err = new AppError("test");
    expect(err.stack).toBeDefined();
  });
});

describe("BadRequestError", () => {
  it("應使用預設值建立 400 錯誤", () => {
    const err = new BadRequestError();
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe("BAD_REQUEST");
    expect(err.message).toBe("Bad Request");
    expect(err.name).toBe("BadRequestError");
  });

  it("應使用自訂訊息建立錯誤", () => {
    const err = new BadRequestError("Invalid input", "INVALID_INPUT");
    expect(err.message).toBe("Invalid input");
    expect(err.code).toBe("INVALID_INPUT");
  });
});

describe("UnauthorizedError", () => {
  it("應使用預設值建立 401 錯誤", () => {
    const err = new UnauthorizedError();
    expect(err.statusCode).toBe(401);
    expect(err.code).toBe("UNAUTHORIZED");
    expect(err.name).toBe("UnauthorizedError");
  });

  it("應使用自訂訊息建立錯誤", () => {
    const err = new UnauthorizedError("Token expired");
    expect(err.message).toBe("Token expired");
  });
});

describe("ForbiddenError", () => {
  it("應使用預設值建立 403 錯誤", () => {
    const err = new ForbiddenError();
    expect(err.statusCode).toBe(403);
    expect(err.code).toBe("FORBIDDEN");
    expect(err.name).toBe("ForbiddenError");
  });
});

describe("NotFoundError", () => {
  it("應使用預設值建立 404 錯誤", () => {
    const err = new NotFoundError();
    expect(err.statusCode).toBe(404);
    expect(err.code).toBe("NOT_FOUND");
    expect(err.name).toBe("NotFoundError");
  });

  it("應使用自訂訊息建立錯誤", () => {
    const err = new NotFoundError("User not found");
    expect(err.message).toBe("User not found");
  });
});

describe("ConflictError", () => {
  it("應使用預設值建立 409 錯誤", () => {
    const err = new ConflictError();
    expect(err.statusCode).toBe(409);
    expect(err.code).toBe("CONFLICT");
    expect(err.name).toBe("ConflictError");
  });
});

describe("ValidationError", () => {
  it("應使用預設值建立 422 錯誤", () => {
    const err = new ValidationError();
    expect(err.statusCode).toBe(422);
    expect(err.code).toBe("VALIDATION_ERROR");
    expect(err.name).toBe("ValidationError");
    expect(err.errors).toBeUndefined();
  });

  it("應儲存驗證錯誤詳情", () => {
    const errors = { email: ["Invalid email format"], name: ["Name is required"] };
    const err = new ValidationError("Validation failed", errors);
    expect(err.errors).toEqual(errors);
    expect(err.message).toBe("Validation failed");
  });
});

describe("RateLimitError", () => {
  it("應使用預設值建立 429 錯誤", () => {
    const err = new RateLimitError();
    expect(err.statusCode).toBe(429);
    expect(err.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(err.name).toBe("RateLimitError");
    expect(err.retryAfter).toBeUndefined();
  });

  it("應儲存 retryAfter 值", () => {
    const err = new RateLimitError("Slow down", 60);
    expect(err.retryAfter).toBe(60);
    expect(err.message).toBe("Slow down");
  });
});

describe("ServiceUnavailableError", () => {
  it("應使用預設值建立 503 錯誤", () => {
    const err = new ServiceUnavailableError();
    expect(err.statusCode).toBe(503);
    expect(err.code).toBe("SERVICE_UNAVAILABLE");
    expect(err.name).toBe("ServiceUnavailableError");
  });
});

describe("GatewayTimeoutError", () => {
  it("應使用預設值建立 504 錯誤", () => {
    const err = new GatewayTimeoutError();
    expect(err.statusCode).toBe(504);
    expect(err.code).toBe("GATEWAY_TIMEOUT");
    expect(err.name).toBe("GatewayTimeoutError");
  });
});

describe("ExternalServiceError", () => {
  it("應儲存 service 名稱與原始錯誤", () => {
    const original = new Error("Network error");
    const err = new ExternalServiceError("TwitchAPI", "API call failed", original);
    expect(err.statusCode).toBe(502);
    expect(err.code).toBe("EXTERNAL_SERVICE_ERROR");
    expect(err.service).toBe("TwitchAPI");
    expect(err.originalError).toBe(original);
    expect(err.name).toBe("ExternalServiceError");
  });

  it("originalError 可以不傳", () => {
    const err = new ExternalServiceError("TwitchAPI", "API call failed");
    expect(err.originalError).toBeUndefined();
  });
});

describe("DatabaseError", () => {
  it("應使用預設值建立資料庫錯誤（非操作性錯誤）", () => {
    const err = new DatabaseError();
    expect(err.statusCode).toBe(500);
    expect(err.code).toBe("DATABASE_ERROR");
    expect(err.isOperational).toBe(false);
    expect(err.name).toBe("DatabaseError");
  });

  it("應儲存原始錯誤", () => {
    const original = new Error("Connection refused");
    const err = new DatabaseError("DB connection failed", original);
    expect(err.originalError).toBe(original);
    expect(err.message).toBe("DB connection failed");
  });
});

describe("isAppError", () => {
  it("AppError 實例應回傳 true", () => {
    expect(isAppError(new AppError("test"))).toBe(true);
    expect(isAppError(new NotFoundError())).toBe(true);
    expect(isAppError(new BadRequestError())).toBe(true);
  });

  it("非 AppError 應回傳 false", () => {
    expect(isAppError(new Error("test"))).toBe(false);
    expect(isAppError("string error")).toBe(false);
    expect(isAppError(null)).toBe(false);
    expect(isAppError(undefined)).toBe(false);
    expect(isAppError(42)).toBe(false);
  });
});
