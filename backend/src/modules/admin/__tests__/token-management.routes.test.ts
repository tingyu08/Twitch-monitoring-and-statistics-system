/**
 * token-management.routes.ts 單元測試
 */

jest.mock("../../../services/token-validation.service", () => ({
  tokenValidationService: {
    markTokenStatus: jest.fn().mockResolvedValue(undefined),
    recoverInvalidTokensWithRefresh: jest.fn().mockResolvedValue({
      total: 0,
      recovered: 0,
      stillInvalid: 0,
      skipped: 0,
    }),
    getTokensNeedingRefresh: jest
      .fn()
      .mockResolvedValue([{ id: "tok1", ownerType: "viewer", streamerId: null, viewerId: "v1" }]),
    getTokenStats: jest.fn().mockResolvedValue({ active: 10, expired: 2 }),
  },
  TokenStatus: {
    ACTIVE: "active",
    EXPIRED: "expired",
    REVOKED: "revoked",
    INVALID: "invalid",
  },
}));

jest.mock("../../../jobs/validate-tokens.job", () => ({
  validateTokensJob: jest.fn().mockResolvedValue({
    success: true,
    durationMs: 123,
    stats: { total: 10, valid: 8, invalid: 2 },
    errors: [],
  }),
  getLastRunResult: jest.fn().mockReturnValue(null),
  getTokenStatusStats: jest.fn().mockResolvedValue({ active: 10, expired: 2 }),
  validateSingleToken: jest.fn().mockResolvedValue({
    isValid: true,
    status: "active",
    message: "Token is valid",
  }),
}));

jest.mock("../../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// ZI：不再 mock validateRequest——handler 已刪不可達的 400 備援分支，
// 驗證層是唯一 400 來源，本檔以真驗證鎖住（拿掉 validateRequest 會紅）。

import request from "supertest";
import express from "express";
import tokenMgmtRouter from "../token-management.routes";
import {
  validateTokensJob,
  getLastRunResult,
  validateSingleToken,
} from "../../../jobs/validate-tokens.job";
import { tokenValidationService } from "../../../services/token-validation.service";

const app = express();
app.use(express.json());
app.use("/api/admin/tokens", tokenMgmtRouter);

describe("token-management.routes", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (validateTokensJob as jest.Mock).mockResolvedValue({
      success: true,
      durationMs: 123,
      stats: { total: 10, valid: 8, invalid: 2 },
      errors: [],
    });
    (getLastRunResult as jest.Mock).mockReturnValue(null);
    (validateSingleToken as jest.Mock).mockResolvedValue({
      isValid: true,
      status: "active",
      message: "Token is valid",
    });
    (tokenValidationService.getTokensNeedingRefresh as jest.Mock).mockResolvedValue([
      { id: "tok1", ownerType: "viewer", streamerId: null, viewerId: "v1" },
    ]);
  });

  // ====================================================
  // GET /stats
  // ====================================================
  describe("GET /stats", () => {
    it("returns token stats", async () => {
      const res = await request(app).get("/api/admin/tokens/stats");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveProperty("tokenStats");
      // NY：假統計欄位已移除
      expect(res.body.data).not.toHaveProperty("activeProviders");
      expect(res.body.data).not.toHaveProperty("activeUserIds");
    });

    it("returns 500 on error", async () => {
      const { getTokenStatusStats } = jest.requireMock("../../../jobs/validate-tokens.job");
      (getTokenStatusStats as jest.Mock).mockRejectedValueOnce(new Error("fail"));
      const res = await request(app).get("/api/admin/tokens/stats");
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });

  // ====================================================
  // POST /validate-all
  // ====================================================
  describe("POST /validate-all", () => {
    it("triggers validation and returns result", async () => {
      const res = await request(app).post("/api/admin/tokens/validate-all");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.stats).toEqual({ total: 10, valid: 8, invalid: 2 });
    });

    it("returns success:false when job result has success=false", async () => {
      (validateTokensJob as jest.Mock).mockResolvedValue({
        success: false,
        durationMs: 50,
        stats: { total: 0, valid: 0, invalid: 0 },
        errors: ["err1", "err2", "e3", "e4", "e5", "e6", "e7", "e8", "e9", "e10", "e11"],
      });
      const res = await request(app).post("/api/admin/tokens/validate-all");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(false);
      // only first 10 errors returned
      expect(res.body.data.errors.length).toBe(10);
      expect(res.body.data.hasMoreErrors).toBe(true);
    });

    it("returns 500 on thrown error", async () => {
      (validateTokensJob as jest.Mock).mockRejectedValue(new Error("crash"));
      const res = await request(app).post("/api/admin/tokens/validate-all");
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });

  // ====================================================
  // POST /:tokenId/validate
  // ====================================================
  describe("POST /recover-invalid (H2)", () => {
    it("recovers invalid tokens with a refresh token and returns the counts", async () => {
      (tokenValidationService.recoverInvalidTokensWithRefresh as jest.Mock).mockResolvedValue({
        total: 3,
        recovered: 1,
        stillInvalid: 1,
        skipped: 1,
      });

      const res = await request(app).post("/api/admin/tokens/recover-invalid");

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual({ total: 3, recovered: 1, stillInvalid: 1, skipped: 1 });
    });

    it("returns 500 when recovery fails", async () => {
      (tokenValidationService.recoverInvalidTokensWithRefresh as jest.Mock).mockRejectedValue(
        new Error("DB down")
      );

      const res = await request(app).post("/api/admin/tokens/recover-invalid");

      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });

  describe("POST /:tokenId/validate", () => {
    it("validates single token", async () => {
      const res = await request(app).post(
        "/api/admin/tokens/550e8400-e29b-41d4-a716-446655440000/validate"
      );
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.isValid).toBe(true);
    });

    it("returns 500 on thrown error", async () => {
      (validateSingleToken as jest.Mock).mockRejectedValue(new Error("fail"));
      const res = await request(app).post(
        "/api/admin/tokens/550e8400-e29b-41d4-a716-446655440000/validate"
      );
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });

  // ====================================================
  // PATCH /:tokenId/status
  // ====================================================
  describe("PATCH /:tokenId/status", () => {
    const validId = "550e8400-e29b-41d4-a716-446655440000";

    it("updates token status to expired", async () => {
      const res = await request(app)
        .patch(`/api/admin/tokens/${validId}/status`)
        .send({ status: "expired", reason: "manual" });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(tokenValidationService.markTokenStatus).toHaveBeenCalledWith(
        validId,
        "expired",
        "manual"
      );
    });

    // ZI：400 一律驗證層 Error 形狀（VALIDATION_ERROR、無 success），
    // 且不得進 service。涵蓋壞 status／缺 status／無 body／reason 過長／
    // PATCH 與 POST 的非 uuid tokenId。
    it.each([
      ["patch", `/api/admin/tokens/${validId}/status`, { status: "UNKNOWN" }],
      ["patch", `/api/admin/tokens/${validId}/status`, {}],
      ["patch", `/api/admin/tokens/${validId}/status`, undefined],
      [
        "patch",
        `/api/admin/tokens/${validId}/status`,
        { status: "active", reason: "x".repeat(501) },
      ],
      ["patch", "/api/admin/tokens/not-a-uuid/status", { status: "active" }],
      ["post", "/api/admin/tokens/not-a-uuid/validate", undefined],
    ] as const)("returns 400 VALIDATION_ERROR for %s %s %j", async (method, url, body) => {
      let req = request(app)[method](url);
      if (body) req = req.send(body);
      const res = await req;
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(res.body).not.toHaveProperty("success");
      expect(tokenValidationService.markTokenStatus).not.toHaveBeenCalled();
      expect(validateSingleToken).not.toHaveBeenCalled();
    });

    it("returns 500 on thrown error", async () => {
      (tokenValidationService.markTokenStatus as jest.Mock).mockRejectedValueOnce(
        new Error("fail")
      );
      const res = await request(app)
        .patch(`/api/admin/tokens/${validId}/status`)
        .send({ status: "revoked" });
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });

    // 第 6 輪審查 HL：不存在的 tokenId（P2025）回 404 不是 500
    it("returns 404 when token does not exist (P2025)", async () => {
      const err = Object.assign(new Error("Record not found"), { code: "P2025" });
      (tokenValidationService.markTokenStatus as jest.Mock).mockRejectedValueOnce(err);
      const res = await request(app)
        .patch(`/api/admin/tokens/${validId}/status`)
        .send({ status: "revoked" });
      expect(res.status).toBe(404);
      expect(res.body.success).toBe(false);
    });
  });

  // ====================================================
  // GET /last-validation
  // ====================================================
  describe("GET /last-validation", () => {
    it("returns null when no job has run", async () => {
      (getLastRunResult as jest.Mock).mockReturnValue(null);
      const res = await request(app).get("/api/admin/tokens/last-validation");
      expect(res.status).toBe(200);
      expect(res.body.data).toBeNull();
    });

    it("returns last result when job has run", async () => {
      (getLastRunResult as jest.Mock).mockReturnValue({
        success: true,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        durationMs: 200,
        stats: { total: 5, valid: 5, invalid: 0 },
        errors: [],
      });
      const res = await request(app).get("/api/admin/tokens/last-validation");
      expect(res.status).toBe(200);
      expect(res.body.data.success).toBe(true);
      expect(res.body.data.duration).toBe("200ms");
    });
  });

  // ====================================================
  // GET /needs-refresh
  // ====================================================
  describe("GET /needs-refresh", () => {
    it("returns tokens needing refresh", async () => {
      const res = await request(app).get("/api/admin/tokens/needs-refresh");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.count).toBe(1);
      expect(res.body.data.tokens[0].id).toBe("tok1");
    });

    it("returns 500 on error", async () => {
      (tokenValidationService.getTokensNeedingRefresh as jest.Mock).mockRejectedValue(
        new Error("fail")
      );
      const res = await request(app).get("/api/admin/tokens/needs-refresh");
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });
});
