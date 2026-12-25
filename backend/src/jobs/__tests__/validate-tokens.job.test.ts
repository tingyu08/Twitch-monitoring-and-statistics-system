/**
 * validate-tokens.job.ts 單元測試
 */

jest.mock("../../services/token-validation.service", () => ({
  tokenValidationService: {
    validateAllActiveTokens: jest.fn().mockResolvedValue({
      total: 10,
      valid: 8,
      invalid: 2,
      transient: 0,
      errors: [],
    }),
    getTokenStats: jest.fn().mockResolvedValue({ active: 8, expired: 2 }),
    validateAndUpdateToken: jest.fn().mockResolvedValue({
      isValid: true,
      status: "active",
      message: "Token is valid",
    }),
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { tokenValidationService } from "../../services/token-validation.service";
import { logger } from "../../utils/logger";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

const jobEntry = (name: string) => getJobStatusSnapshot().find((j) => j.jobName === name);

// Import after mocks
let validateTokensJob: () => Promise<unknown>;
let getLastRunResult: () => unknown;
let getTokenStatusStats: () => Promise<unknown>;
let validateSingleToken: (id: string) => Promise<unknown>;

beforeAll(async () => {
  const mod = await import("../../jobs/validate-tokens.job");
  validateTokensJob = mod.validateTokensJob;
  getLastRunResult = mod.getLastRunResult;
  getTokenStatusStats = mod.getTokenStatusStats;
  validateSingleToken = mod.validateSingleToken;
});

describe("validateTokensJob", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobStatusForTests();
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockResolvedValue({
      total: 10,
      valid: 8,
      invalid: 2,
      transient: 0,
      errors: [],
    });
  });

  it("runs successfully and returns job result", async () => {
    const result = (await validateTokensJob()) as {
      success: boolean;
      stats: { total: number; valid: number; invalid: number };
      errors: string[];
      durationMs: number;
    };
    expect(result.success).toBe(true);
    expect(result.stats.total).toBe(10);
    expect(result.stats.valid).toBe(8);
    expect(result.stats.invalid).toBe(2);
    expect(logger.info).toHaveBeenCalled();
    // WV：已判定失效算 notFound 不降級
    expect(jobEntry("validate-tokens")?.lastOutcome).toBe("success");
    expect(jobEntry("validate-tokens")?.lastNotFound).toBe(2);
  });

  it("全部 errored（解密/DB 拋錯）記 failure，不可假成功（WV ERR-2）", async () => {
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockResolvedValue({
      total: 3,
      valid: 0,
      invalid: 3,
      transient: 0,
      errored: 3,
      errors: ["Token t1: decrypt failed"],
    });

    const result = (await validateTokensJob()) as { success: boolean };

    // AAO：全 errored 不可 success:true 假成功
    expect(result.success).toBe(false);
    expect(jobEntry("validate-tokens")?.lastOutcome).toBe("failure");
    expect(jobEntry("validate-tokens")?.lastFailed).toBe(3);
    expect(jobEntry("validate-tokens")?.lastNotFound).toBe(0);
    expect(JSON.stringify(jobEntry("validate-tokens"))).not.toContain("t1");
  });

  it("全部 transient 記 failure（WV ERR-2）", async () => {
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockResolvedValue({
      total: 2,
      valid: 0,
      invalid: 0,
      transient: 2,
      errored: 0,
      errors: [],
    });

    const result = (await validateTokensJob()) as { success: boolean };

    expect(result.success).toBe(false);
    expect(jobEntry("validate-tokens")?.lastOutcome).toBe("failure");
  });

  // AAO：partial（有 valid 也有 errored/transient）同樣非完整成功，
  // success 由 recordJobRun outcome 推導；lastRunResult 同步。
  it.each([
    ["errored", { total: 2, valid: 1, invalid: 1, transient: 0, errored: 1, errors: [] }],
    ["transient", { total: 2, valid: 1, invalid: 0, transient: 1, errored: 0, errors: [] }],
  ])("partial run with %s returns success=false (AAO)", async (_label, stats) => {
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockResolvedValue(stats);

    const result = (await validateTokensJob()) as { success: boolean };

    expect(result.success).toBe(false);
    expect(jobEntry("validate-tokens")?.lastOutcome).toBe("partial");
    expect((getLastRunResult() as { success: boolean }).success).toBe(false);
  });

  it("total=0 returns success=true (AAO)", async () => {
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockResolvedValue({
      total: 0,
      valid: 0,
      invalid: 0,
      transient: 0,
      errored: 0,
      errors: [],
    });

    const result = (await validateTokensJob()) as { success: boolean };

    expect(result.success).toBe(true);
    expect(jobEntry("validate-tokens")?.lastOutcome).toBe("success");
  });

  it("logs warning when invalid rate > 10%", async () => {
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockResolvedValue({
      total: 10,
      valid: 2,
      invalid: 8,
      transient: 0,
      errors: [],
    });
    const result = (await validateTokensJob()) as { success: boolean };
    expect(result.success).toBe(true);
    expect(logger.warn).toHaveBeenCalled();
  });

  it("excludes transient failures from the invalid-rate denominator (H2)", async () => {
    // 10 顆裡 1 顆真的 invalid、1 顆暫時性失敗：舊分母 10 會算成 10%（不告警），
    // 新分母 10 - 1 = 9 會算成 11.1%（告警）。
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockResolvedValue({
      total: 10,
      valid: 8,
      invalid: 1,
      transient: 1,
      errors: [],
    });
    const result = (await validateTokensJob()) as {
      success: boolean;
      stats: { transient: number };
    };
    // AAO：transient>0 為 partial，success=false（本案主題仍是分母）
    expect(result.success).toBe(false);
    expect(result.stats.transient).toBe(1);
    expect(logger.warn).toHaveBeenCalled();
  });

  it("does not log warning when invalid rate <= 10%", async () => {
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockResolvedValue({
      total: 10,
      valid: 9,
      invalid: 1,
      transient: 0,
      errors: [],
    });
    await validateTokensJob();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("handles errors gracefully and returns success=false", async () => {
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockRejectedValue(
      new Error("DB crash")
    );
    const result = (await validateTokensJob()) as {
      success: boolean;
      errors: string[];
    };
    expect(result.success).toBe(false);
    expect(jobEntry("validate-tokens")?.lastOutcome).toBe("failure");
    expect(result.errors[0]).toContain("DB crash");
    expect(logger.error).toHaveBeenCalled();
  });

  it("handles non-Error rejection", async () => {
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockRejectedValue("string error");
    const result = (await validateTokensJob()) as { success: boolean; errors: string[] };
    expect(result.success).toBe(false);
    expect(result.errors[0]).toBe("Unknown error");
  });

  it("deduplicates concurrent calls (service called only once)", async () => {
    let callCount = 0;
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockImplementation(async () => {
      callCount++;
      return { total: 1, valid: 1, invalid: 0, transient: 0, errors: [] };
    });

    await Promise.all([validateTokensJob(), validateTokensJob()]);
    expect(callCount).toBe(1);
  });
});

describe("getLastRunResult", () => {
  it("returns the result of the last run", async () => {
    (tokenValidationService.validateAllActiveTokens as jest.Mock).mockResolvedValue({
      total: 5,
      valid: 5,
      invalid: 0,
      errors: [],
    });
    await validateTokensJob();
    const result = getLastRunResult() as { success: boolean; stats: { total: number } };
    expect(result).not.toBeNull();
    expect(result.success).toBe(true);
    expect(result.stats.total).toBe(5);
  });
});

describe("getTokenStatusStats", () => {
  it("delegates to tokenValidationService.getTokenStats", async () => {
    const stats = await getTokenStatusStats();
    expect(tokenValidationService.getTokenStats).toHaveBeenCalled();
    expect(stats).toEqual({ active: 8, expired: 2 });
  });
});

describe("validateSingleToken", () => {
  it("delegates to tokenValidationService.validateAndUpdateToken", async () => {
    const result = (await validateSingleToken("tok-123")) as {
      isValid: boolean;
      status: string;
      message: string;
    };
    expect(tokenValidationService.validateAndUpdateToken).toHaveBeenCalledWith("tok-123");
    expect(result.isValid).toBe(true);
    expect(result.status).toBe("active");
  });
});
