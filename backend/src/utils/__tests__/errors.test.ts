/**
 * errors.ts 單元測試
 *
 * 測試範圍：
 * - AppError 子類別的建構與屬性（HT 後僅剩實際使用的類別）
 */

import {
  AppError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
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
