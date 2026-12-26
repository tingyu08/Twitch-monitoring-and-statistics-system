/**
 * 第 6 輪審查 ZK：admin token 批次端點 strict 驗證（真 validateRequest）。
 * 既有 token-management.routes.test.ts 把 validateRequest mock 成放行，
 * 拒絕行為必須在這裡用真 middleware 驗，避免假綠。
 * recover-invalid/validate-all 原本無驗證，?dryRun=true 會真刷新/真驗證。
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
    getTokensNeedingRefresh: jest.fn().mockResolvedValue([]),
    validateAndUpdateToken: jest.fn().mockResolvedValue({ isValid: true }),
    getTokenStats: jest.fn().mockResolvedValue({}),
  },
  TokenStatus: {
    ACTIVE: "active",
    EXPIRED: "expired",
    REVOKED: "revoked",
    INVALID: "invalid",
  },
}));

jest.mock("../../../services/token-validation-job.service", () => ({
  validateTokensJob: jest.fn().mockResolvedValue({
    success: true,
    durationMs: 1,
    stats: { total: 0, valid: 0, invalid: 0 },
    errors: [],
  }),
  getLastRunResult: jest.fn().mockReturnValue(null),
}));

jest.mock("../../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import request from "supertest";
import express from "express";
import tokenMgmtRouter from "../token-management.routes";
import { validateTokensJob } from "../../../services/token-validation-job.service";
import { tokenValidationService } from "../../../services/token-validation.service";

const app = express();
app.use(express.json());
app.use("/api/admin/tokens", tokenMgmtRouter);

const validId = "550e8400-e29b-41d4-a716-446655440000";

describe("admin token strict validation (ZK)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(["/api/admin/tokens/recover-invalid", "/api/admin/tokens/validate-all"])(
    "POST %s?dryRun=true rejects 400 without running the batch",
    async (path) => {
      const res = await request(app).post(`${path}?dryRun=true`);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(tokenValidationService.recoverInvalidTokensWithRefresh).not.toHaveBeenCalled();
      expect(validateTokensJob).not.toHaveBeenCalled();
    }
  );

  it.each(["/api/admin/tokens/recover-invalid", "/api/admin/tokens/validate-all"])(
    "POST %s with body { dryRun: true } rejects 400 without running the batch",
    async (path) => {
      const res = await request(app).post(path).send({ dryRun: true });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(tokenValidationService.recoverInvalidTokensWithRefresh).not.toHaveBeenCalled();
      expect(validateTokensJob).not.toHaveBeenCalled();
    }
  );

  it("POST recover-invalid/validate-all without parameters still run", async () => {
    const recover = await request(app).post("/api/admin/tokens/recover-invalid");
    expect(recover.status).toBe(200);
    const validateAll = await request(app).post("/api/admin/tokens/validate-all");
    expect(validateAll.status).toBe(200);
  });

  it("POST /:tokenId/validate?dryRun=true rejects 400 without validating", async () => {
    const res = await request(app).post(`/api/admin/tokens/${validId}/validate?dryRun=true`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(tokenValidationService.validateAndUpdateToken).not.toHaveBeenCalled();
  });

  it("PATCH /:tokenId/status rejects misspelled body field and query misuse", async () => {
    const misspelled = await request(app)
      .patch(`/api/admin/tokens/${validId}/status`)
      .send({ status: "expired", reasom: "manual" });
    expect(misspelled.status).toBe(400);
    expect(misspelled.body.code).toBe("VALIDATION_ERROR");

    const byQuery = await request(app)
      .patch(`/api/admin/tokens/${validId}/status?status=expired`)
      .send({ status: "expired" });
    expect(byQuery.status).toBe(400);
    expect(tokenValidationService.markTokenStatus).not.toHaveBeenCalled();
  });

  it("PATCH /:tokenId/status with valid body still updates", async () => {
    const res = await request(app)
      .patch(`/api/admin/tokens/${validId}/status`)
      .send({ status: "expired", reason: "manual" });
    expect(res.status).toBe(200);
    expect(tokenValidationService.markTokenStatus).toHaveBeenCalledWith(
      validId,
      "expired",
      "manual"
    );
  });
});
