/**
 * Tests for error-response（第 6 輪審查 VU / ERR-3）
 * 統一格式 { error, code, details? }；前端 httpClient 優先讀 error。
 */

import type { Response } from "express";
import { rateLimitBody, sendError } from "../error-response";

function mockRes() {
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return res as unknown as Response & {
    status: jest.Mock;
    json: jest.Mock;
  };
}

describe("sendError", () => {
  it("sends { error, code } without details when omitted", () => {
    const res = mockRes();
    sendError(res, 404, "NOT_FOUND", "Not Found");
    expect(res.status).toHaveBeenCalledWith(404);
    expect(res.json).toHaveBeenCalledWith({ error: "Not Found", code: "NOT_FOUND" });
  });

  it("includes details when provided", () => {
    const res = mockRes();
    sendError(res, 400, "VALIDATION_ERROR", "Validation Error", [
      { path: "name", message: "required" },
    ]);
    expect(res.json).toHaveBeenCalledWith({
      error: "Validation Error",
      code: "VALIDATION_ERROR",
      details: [{ path: "name", message: "required" }],
    });
  });

  it("keeps message text in error field for frontend compatibility", () => {
    const res = mockRes();
    sendError(res, 401, "UNAUTHORIZED", "未授權");
    expect(res.json).toHaveBeenCalledWith({ error: "未授權", code: "UNAUTHORIZED" });
  });
});

describe("rateLimitBody", () => {
  it("統一帶 RATE_LIMITED code（WX，前端對照表專屬翻譯）", () => {
    expect(rateLimitBody("Too many requests, please try again later.")).toEqual({
      error: "Too many requests, please try again later.",
      code: "RATE_LIMITED",
    });
  });
});
