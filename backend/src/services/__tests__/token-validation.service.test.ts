/**
 * TokenValidationService 單元測試
 */

// 設置環境變數避免 delay 造成測試等待
process.env.TOKEN_VALIDATION_DELAY_MS = "0";

jest.mock("../../db/prisma", () => ({
  prisma: {
    twitchToken: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      groupBy: jest.fn(),
    },
  },
}));

jest.mock("axios");

jest.mock("../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("../../utils/crypto.utils", () => ({
  decryptToken: jest.fn((t: string) => `decrypted_${t}`),
  isCiphertextKeyKnown: jest.fn((t: string) => t.startsWith("known:")),
}));

// token-refresh 是共用模組，在此 mock 掉（真的 refresh 邏輯
// 由 token-refresh.test.ts 覆蓋）。isRefreshTokenInvalidError 照真的邏輯寫。
jest.mock("../token-refresh", () => ({
  refreshAndPersistToken: jest.fn(),
  // 照真邏輯以型別判斷
  isRefreshTokenInvalidError: (error: unknown) =>
    error instanceof jest.requireActual("../../utils/errors").RefreshTokenInvalidError,
}));

import axios from "axios";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { decryptToken, isCiphertextKeyKnown } from "../../utils/crypto.utils";
import { tokenValidationService, TokenStatus } from "../token-validation.service";
import { refreshAndPersistToken } from "../token-refresh";
import { RefreshTokenInvalidError, TokenRevokedError } from "../../utils/errors";
import { TimeoutError } from "../../utils/timeout.utils";

const mockedRefreshAndPersistToken = refreshAndPersistToken as jest.Mock;

const mockedAxios = axios as jest.Mocked<typeof axios>;
const mockedFindUnique = prisma.twitchToken.findUnique as jest.Mock;
const mockedFindMany = prisma.twitchToken.findMany as jest.Mock;
const mockedUpdate = prisma.twitchToken.update as jest.Mock;
const mockedUpdateMany = prisma.twitchToken.updateMany as jest.Mock;
const mockedGroupBy = prisma.twitchToken.groupBy as jest.Mock;
const mockedDecryptToken = decryptToken as jest.Mock;

// 輔助：建立假 token DB 記錄
function makeToken(
  overrides: Partial<{
    id: string;
    accessToken: string;
    status: string;
    failureCount: number;
    lastValidatedAt: Date | null;
    ownerType: string;
    streamerId: string | null;
    viewerId: string | null;
    refreshToken: string | null;
  }> = {}
) {
  return {
    id: "token-1",
    accessToken: "encrypted_access",
    status: TokenStatus.ACTIVE,
    failureCount: 0,
    lastValidatedAt: null,
    ownerType: "streamer",
    streamerId: "streamer-1",
    viewerId: null,
    refreshToken: null,
    ...overrides,
  };
}

beforeEach(() => {
  jest.resetAllMocks();
  // 重置 decryptToken 的 mock 實作（resetAllMocks 會清除 mock 實作）
  (decryptToken as jest.Mock).mockImplementation((t: string) => `decrypted_${t}`);
  (isCiphertextKeyKnown as jest.Mock).mockImplementation((t: string) => t.startsWith("known:"));
});

// ─────────────────────────────────────────────────────────────────────────────
// validateToken
// ─────────────────────────────────────────────────────────────────────────────
describe("validateToken", () => {
  it("returns isValid:true and status:ACTIVE when Twitch API returns 200", async () => {
    mockedAxios.get.mockResolvedValue({
      status: 200,
      data: { client_id: "c1", login: "user", scopes: [], user_id: "u1", expires_in: 3600 },
    });

    const result = await tokenValidationService.validateToken("someToken");

    expect(result.isValid).toBe(true);
    expect(result.status).toBe(TokenStatus.ACTIVE);
    expect(result.shouldRetry).toBe(false);
    expect(result.message).toContain("3600");
  });

  it("returns INVALID on 401 even with expired wording (no message-text branching)", async () => {
    mockedAxios.get.mockResolvedValue({
      status: 401,
      data: { message: "Token has expired" },
    });

    const result = await tokenValidationService.validateToken("someToken");

    expect(result.isValid).toBe(false);
    expect(result.status).toBe(TokenStatus.INVALID);
    expect(result.shouldRetry).toBe(false);
    expect(result.message).toBe("Token has expired");
  });

  it("returns isValid:false, status:INVALID, shouldRetry:false when 401 with non-expired message", async () => {
    mockedAxios.get.mockResolvedValue({
      status: 401,
      data: { message: "Invalid access token" },
    });

    const result = await tokenValidationService.validateToken("someToken");

    expect(result.isValid).toBe(false);
    expect(result.status).toBe(TokenStatus.INVALID);
    expect(result.shouldRetry).toBe(false);
    expect(result.message).toBe("Invalid access token");
  });

  it("returns isValid:false, shouldRetry:true when status code is 500", async () => {
    mockedAxios.get.mockResolvedValue({
      status: 500,
      data: {},
    });

    const result = await tokenValidationService.validateToken("someToken");

    expect(result.isValid).toBe(false);
    expect(result.shouldRetry).toBe(true);
    expect(result.message).toContain("500");
    // 5xx 是暫時性失敗，不是驗證失敗。
    expect(result.transient).toBe(true);
  });

  it("returns transient:true when status code is 429", async () => {
    mockedAxios.get.mockResolvedValue({
      status: 429,
      data: {},
    });

    const result = await tokenValidationService.validateToken("someToken");

    expect(result.isValid).toBe(false);
    expect(result.shouldRetry).toBe(true);
    expect(result.transient).toBe(true);
  });

  it("passes validateStatus callback that accepts status codes below 500", async () => {
    mockedAxios.get.mockResolvedValue({
      status: 200,
      data: { client_id: "c1", login: "user", scopes: [], user_id: "u1", expires_in: 60 },
    });

    await tokenValidationService.validateToken("someToken");

    const config = mockedAxios.get.mock.calls[0]![1] as {
      validateStatus: (status: number) => boolean;
      timeout: number;
    };

    expect(config.validateStatus(499)).toBe(true);
    expect(config.validateStatus(500)).toBe(false);
    // 無逾時會卡死 validate-tokens job。
    expect(config.timeout).toBe(10_000);
  });

  it("returns isValid:false, shouldRetry:true when axios throws an error", async () => {
    mockedAxios.get.mockRejectedValue(new Error("Network error"));

    const result = await tokenValidationService.validateToken("someToken");

    expect(result.isValid).toBe(false);
    expect(result.shouldRetry).toBe(true);
    expect(result.message).toBe("Network error");
    expect(logger.error).toHaveBeenCalled();
    // 網路錯誤是暫時性失敗。
    expect(result.transient).toBe(true);
  });

  it("does not log raw axios error config containing Authorization (BC)", async () => {
    const axiosError = new Error("Request failed with status code 503") as Error & {
      code: string;
      config: { headers: { Authorization: string } };
      response: { status: number };
      isAxiosError: boolean;
    };
    axiosError.code = "ERR_BAD_RESPONSE";
    axiosError.config = { headers: { Authorization: "OAuth FAKE_SECRET_TOKEN" } };
    axiosError.response = { status: 503 };
    axiosError.isAxiosError = true;
    (mockedAxios.isAxiosError as unknown as jest.Mock).mockImplementation((e: unknown) =>
      Boolean((e as { isAxiosError?: boolean })?.isAxiosError)
    );
    mockedAxios.get.mockRejectedValue(axiosError);

    const result = await tokenValidationService.validateToken("FAKE_SECRET_TOKEN");

    expect(result.transient).toBe(true);
    const logged = JSON.stringify((logger.error as jest.Mock).mock.calls);
    expect(logged).not.toContain("FAKE_SECRET_TOKEN");
    expect(logged).not.toContain("Authorization");
    expect(logger.error).toHaveBeenCalledWith(
      "Token Validation",
      "Failed to validate token",
      expect.objectContaining({ code: "ERR_BAD_RESPONSE", status: 503 })
    );
  });

  it("returns Unknown error when axios rejects with a non-Error value", async () => {
    mockedAxios.get.mockRejectedValue("non-error-rejection");

    const result = await tokenValidationService.validateToken("someToken");

    expect(result.isValid).toBe(false);
    expect(result.shouldRetry).toBe(true);
    expect(result.message).toBe("Unknown error");
  });

  it("uses default message when 401 response has no message body", async () => {
    mockedAxios.get.mockResolvedValue({
      status: 401,
      data: null,
    });

    const result = await tokenValidationService.validateToken("someToken");

    expect(result.isValid).toBe(false);
    expect(result.status).toBe(TokenStatus.INVALID);
    expect(result.shouldRetry).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// validateAndUpdateToken
// ─────────────────────────────────────────────────────────────────────────────
describe("validateAndUpdateToken", () => {
  it("returns invalid result when token not found in DB", async () => {
    mockedFindUnique.mockResolvedValue(null);

    const result = await tokenValidationService.validateAndUpdateToken("missing-id");

    expect(result.isValid).toBe(false);
    expect(result.status).toBe(TokenStatus.INVALID);
    expect(result.message).toContain("not found");
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it("skips DB update when token is ACTIVE, failureCount=0, and recently validated", async () => {
    // lastValidatedAt is very recent → skip update
    const recentTime = new Date(Date.now() - 1000); // 1 second ago
    const token = makeToken({
      status: TokenStatus.ACTIVE,
      failureCount: 0,
      lastValidatedAt: recentTime,
    });
    mockedFindUnique.mockResolvedValue(token);
    mockedAxios.get.mockResolvedValue({
      status: 200,
      data: { expires_in: 1000, client_id: "c", login: "l", scopes: [], user_id: "u" },
    });

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(result.isValid).toBe(true);
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it("updates DB when token is valid but has never been validated (lastValidatedAt=null)", async () => {
    const token = makeToken({ status: TokenStatus.ACTIVE, failureCount: 0, lastValidatedAt: null });
    mockedFindUnique.mockResolvedValue(token);
    mockedAxios.get.mockResolvedValue({
      status: 200,
      data: { expires_in: 1000, client_id: "c", login: "l", scopes: [], user_id: "u" },
    });
    mockedUpdate.mockResolvedValue({});

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(result.isValid).toBe(true);
    // touch CAS 帶讀到的 access 密文與 status
    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "token-1", accessToken: "encrypted_access", status: TokenStatus.ACTIVE },
        data: expect.objectContaining({ status: TokenStatus.ACTIVE, failureCount: 0 }),
      })
    );
  });

  it("updates DB when token is valid but failureCount > 0", async () => {
    const token = makeToken({ status: TokenStatus.ACTIVE, failureCount: 1, lastValidatedAt: null });
    mockedFindUnique.mockResolvedValue(token);
    mockedAxios.get.mockResolvedValue({
      status: 200,
      data: { expires_in: 500, client_id: "c", login: "l", scopes: [], user_id: "u" },
    });
    mockedUpdate.mockResolvedValue({});

    await tokenValidationService.validateAndUpdateToken("token-1");

    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "token-1", accessToken: "encrypted_access", status: TokenStatus.ACTIVE },
        data: expect.objectContaining({ failureCount: 0 }),
      })
    );
  });

  it("increments failureCount and keeps original status when failureCount < MAX (3)", async () => {
    const token = makeToken({ status: TokenStatus.ACTIVE, failureCount: 1 });
    mockedFindUnique.mockResolvedValue(token);
    mockedAxios.get.mockResolvedValue({
      status: 401,
      data: { message: "Invalid access token" },
    });
    mockedUpdate.mockResolvedValue({});

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(result.isValid).toBe(false);
    // 失敗計數 CAS 帶讀到的 access/status/failureCount
    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "token-1",
          accessToken: "encrypted_access",
          status: TokenStatus.ACTIVE,
          failureCount: 1,
        },
        data: expect.objectContaining({
          failureCount: 2,
          status: TokenStatus.ACTIVE, // 原始 status，因 newFailureCount(2) < MAX(3)
        }),
      })
    );
  });

  it("sets status from validation result when failureCount reaches MAX (3)", async () => {
    const token = makeToken({ status: TokenStatus.ACTIVE, failureCount: 2 });
    mockedFindUnique.mockResolvedValue(token);
    mockedAxios.get.mockResolvedValue({
      status: 401,
      data: { message: "Token has expired" },
    });
    mockedUpdate.mockResolvedValue({});

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(result.isValid).toBe(false);
    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "token-1",
          accessToken: "encrypted_access",
          status: TokenStatus.ACTIVE,
          failureCount: 2,
        },
        data: expect.objectContaining({
          failureCount: 3,
          status: TokenStatus.INVALID, // 來自 result.status（401 不以文案分過期）
        }),
      })
    );
    expect(logger.warn).toHaveBeenCalled();
  });

  it("uses decryptToken before calling validateToken", async () => {
    const token = makeToken({ accessToken: "raw_encrypted" });
    mockedFindUnique.mockResolvedValue(token);
    mockedAxios.get.mockResolvedValue({
      status: 200,
      data: { expires_in: 100, client_id: "c", login: "l", scopes: [], user_id: "u" },
    });
    mockedUpdate.mockResolvedValue({});

    await tokenValidationService.validateAndUpdateToken("token-1");

    expect(mockedDecryptToken).toHaveBeenCalledWith("raw_encrypted");
    expect(mockedAxios.get).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "OAuth decrypted_raw_encrypted",
        }),
      })
    );
  });
  // 401 先試 refresh，靠刷新結果決定狀態。
  it("refreshes the token on 401 and returns valid when refresh succeeds", async () => {
    const token = makeToken({ refreshToken: "enc-refresh", failureCount: 2 });
    mockedFindUnique.mockResolvedValue(token);
    mockedAxios.get.mockResolvedValue({
      status: 401,
      data: { message: "Invalid access token" },
    });
    mockedRefreshAndPersistToken.mockResolvedValue({
      accessToken: "new-access",
      expiresIn: 14400,
    });

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(mockedRefreshAndPersistToken).toHaveBeenCalledWith("token-1", "enc-refresh");
    expect(result.isValid).toBe(true);
    expect(result.status).toBe(TokenStatus.ACTIVE);
    expect(result.transient).toBe(false);
    // DB 更新由共用的 refresh helper 做，validateAndUpdateToken 不自己再寫。
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  it("marks token INVALID with failureCount=MAX when the refresh token is dead", async () => {
    const token = makeToken({ refreshToken: "enc-refresh", failureCount: 1 });
    mockedFindUnique.mockResolvedValue(token);
    mockedAxios.get.mockResolvedValue({
      status: 401,
      data: { message: "Invalid access token" },
    });
    mockedRefreshAndPersistToken.mockRejectedValue(new RefreshTokenInvalidError());
    mockedUpdateMany.mockResolvedValue({ count: 1 });

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(result.isValid).toBe(false);
    expect(result.status).toBe(TokenStatus.INVALID);
    expect(result.transient).toBe(false);
    // 世代守衛標記，where 帶列上 refresh 密文 CAS + 非 REVOKED
    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "token-1", refreshToken: "enc-refresh", status: { not: "revoked" } },
        data: expect.objectContaining({ status: TokenStatus.INVALID, failureCount: 3 }),
      })
    );
  });

  // 讀到手動 REVOKED 直接回報，不打 Twitch、不刷新、不寫入
  // （access 有效也不復活、失敗計數不把 REVOKED 寫成 INVALID）。
  it("returns REVOKED without validating when the row is manually revoked (AAR)", async () => {
    mockedFindUnique.mockResolvedValue(
      makeToken({ status: TokenStatus.REVOKED, refreshToken: "enc-refresh", failureCount: 2 })
    );
    const result = await tokenValidationService.validateAndUpdateToken("token-1");
    expect(result).toMatchObject({
      isValid: false,
      status: TokenStatus.REVOKED,
      transient: false,
      shouldRetry: false,
    });
    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(mockedRefreshAndPersistToken).not.toHaveBeenCalled();
    expect(mockedUpdateMany).not.toHaveBeenCalled();
  });

  // refresh-invalid 標記 superseded（別路徑已換新 pair）回
  // transient，job 不誤計 invalid；被 REVOKED 回 revoked 非 transient。
  it.each([
    [
      "superseded",
      { status: TokenStatus.ACTIVE, refreshToken: "enc-other" },
      true,
      TokenStatus.ACTIVE,
    ],
    [
      "revoked",
      { status: TokenStatus.REVOKED, refreshToken: "enc-refresh" },
      false,
      TokenStatus.REVOKED,
    ],
  ])("mark outcome %s classifies the result (AAR)", async (_label, rowNow, transient, status) => {
    mockedFindUnique
      .mockResolvedValueOnce(makeToken({ refreshToken: "enc-refresh", failureCount: 1 }))
      .mockResolvedValue(rowNow);
    mockedAxios.get.mockResolvedValue({
      status: 401,
      data: { message: "Invalid access token" },
    });
    mockedRefreshAndPersistToken.mockRejectedValue(new RefreshTokenInvalidError());
    const result = await tokenValidationService.validateAndUpdateToken("token-1");
    expect(result.transient).toBe(transient);
    expect(result.status).toBe(status);
    expect(mockedUpdateMany).not.toHaveBeenCalled();
  });

  // 刷新期間被 REVOKED（TokenRevokedError）回 revoked 非 transient
  it("returns REVOKED when refresh hits a manual revoke (AAR)", async () => {
    mockedFindUnique.mockResolvedValue(makeToken({ refreshToken: "enc-refresh" }));
    mockedAxios.get.mockResolvedValue({
      status: 401,
      data: { message: "Invalid access token" },
    });
    mockedRefreshAndPersistToken.mockRejectedValue(new TokenRevokedError());
    const result = await tokenValidationService.validateAndUpdateToken("token-1");
    expect(result).toMatchObject({ status: TokenStatus.REVOKED, transient: false });
    expect(mockedUpdateMany).not.toHaveBeenCalled();
  });

  it("does not touch the DB when refresh fails transiently", async () => {
    const token = makeToken({ refreshToken: "enc-refresh", failureCount: 1 });
    mockedFindUnique.mockResolvedValue(token);
    mockedAxios.get.mockResolvedValue({
      status: 401,
      data: { message: "Invalid access token" },
    });
    mockedRefreshAndPersistToken.mockRejectedValue(new Error("Failed to refresh access token"));

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(result.isValid).toBe(false);
    expect(result.transient).toBe(true);
    // 回傳的 status 是 DB 現狀，不是 INVALID。
    expect(result.status).toBe(TokenStatus.ACTIVE);
    expect(mockedUpdate).not.toHaveBeenCalled();
  });

  // refresh owner 查詢逾時原樣 rethrow（批次旗標中止整批、
  // 單顆 admin 500），不吞成 transient、不寫 DB。
  it("rethrows TimeoutError from refresh instead of returning transient (AAO)", async () => {
    const token = makeToken({ refreshToken: "enc-refresh", failureCount: 1 });
    mockedFindUnique.mockResolvedValue(token);
    mockedAxios.get.mockResolvedValue({
      status: 401,
      data: { message: "Invalid access token" },
    });
    const timeout = new TimeoutError("refreshAndPersistToken owner lookup timed out", 30_000);
    mockedRefreshAndPersistToken.mockRejectedValue(timeout);

    await expect(tokenValidationService.validateAndUpdateToken("token-1")).rejects.toBe(timeout);
    expect(mockedUpdate).not.toHaveBeenCalled();
    expect(mockedUpdateMany).not.toHaveBeenCalled();
  });

  // 解密失敗分類：金鑰指紋是自己的（known:）是該列損壞，
  // 標 INVALID 並計 decryptFailed；指紋未知是金鑰問題，
  // 維持拋錯不寫 DB，修好金鑰即恢復。
  it("marks INVALID when the refresh token ciphertext is corrupt", async () => {
    mockedFindUnique.mockResolvedValue(
      makeToken({ accessToken: "enc-access", refreshToken: "known:corrupt-refresh" })
    );
    (decryptToken as jest.Mock).mockImplementation((t: string) => {
      if (t.includes("corrupt")) throw new Error("Token decryption failed");
      return `decrypted_${t}`;
    });
    mockedUpdateMany.mockResolvedValue({ count: 1 });

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(result).toMatchObject({
      isValid: false,
      status: TokenStatus.INVALID,
      transient: false,
      decryptFailed: true,
    });
    expect(mockedUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "token-1",
        accessToken: "enc-access",
        refreshToken: "known:corrupt-refresh",
        status: { not: TokenStatus.REVOKED },
      },
      data: { status: TokenStatus.INVALID, failureCount: 3 },
    });
    // access 還有效也不驗證、不刷新：refresh 已不可用
    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(mockedRefreshAndPersistToken).not.toHaveBeenCalled();
  });

  it("throws without writing when the refresh key fingerprint is unknown", async () => {
    mockedFindUnique.mockResolvedValue(
      makeToken({ accessToken: "enc-access", refreshToken: "unknown-key-refresh" })
    );
    (decryptToken as jest.Mock).mockImplementation((t: string) => {
      if (t.includes("unknown-key")) throw new Error("Token decryption failed");
      return `decrypted_${t}`;
    });

    await expect(tokenValidationService.validateAndUpdateToken("token-1")).rejects.toThrow(
      "Token decryption failed"
    );
    expect(mockedUpdateMany).not.toHaveBeenCalled();
  });

  it("marks INVALID when only the access token is corrupt and there is no refresh", async () => {
    mockedFindUnique.mockResolvedValue(
      makeToken({ accessToken: "known:corrupt-access", refreshToken: null })
    );
    (decryptToken as jest.Mock).mockImplementation((t: string) => {
      if (t.includes("corrupt")) throw new Error("Token decryption failed");
      return `decrypted_${t}`;
    });
    mockedUpdateMany.mockResolvedValue({ count: 1 });

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(result).toMatchObject({ status: TokenStatus.INVALID, decryptFailed: true });
    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ refreshToken: null }),
        data: { status: TokenStatus.INVALID, failureCount: 3 },
      })
    );
  });

  it("heals via refresh when only the access token is corrupt", async () => {
    mockedFindUnique.mockResolvedValue(
      makeToken({ accessToken: "known:corrupt-access", refreshToken: "enc-refresh" })
    );
    (decryptToken as jest.Mock).mockImplementation((t: string) => {
      if (t.includes("corrupt")) throw new Error("Token decryption failed");
      return `decrypted_${t}`;
    });
    mockedRefreshAndPersistToken.mockResolvedValue({
      accessToken: "new-access",
      expiresIn: 14400,
    });

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(result.isValid).toBe(true);
    expect(result.status).toBe(TokenStatus.ACTIVE);
    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(mockedRefreshAndPersistToken).toHaveBeenCalledWith("token-1", "enc-refresh");
  });

  it("returns transient when the decrypt-failure CAS loses to a concurrent write", async () => {
    mockedFindUnique.mockResolvedValue(
      makeToken({ accessToken: "enc-access", refreshToken: "known:corrupt-refresh" })
    );
    (decryptToken as jest.Mock).mockImplementation((t: string) => {
      if (t.includes("corrupt")) throw new Error("Token decryption failed");
      return `decrypted_${t}`;
    });
    mockedUpdateMany.mockResolvedValue({ count: 0 });

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(result.transient).toBe(true);
    expect(result.decryptFailed).toBeUndefined();
  });

  it("does not touch the DB on transient validation failure and keeps DB status", async () => {
    const token = makeToken({ failureCount: 2 });
    mockedFindUnique.mockResolvedValue(token);
    mockedAxios.get.mockResolvedValue({ status: 500, data: {} });

    const result = await tokenValidationService.validateAndUpdateToken("token-1");

    expect(result.isValid).toBe(false);
    expect(result.transient).toBe(true);
    expect(result.status).toBe(TokenStatus.ACTIVE);
    expect(mockedUpdate).not.toHaveBeenCalled();
  });
  // 首查卡死 LONG 逾時 throw（單顆路由回 500，不假裝
  // notFound/invalid）；逾時後查詢才回來也不得繼續驗證/寫入，
  // 分辨「只包讀取」與「包住整支函式」。
  it("throws TimeoutError (LONG) when token lookup hangs and does not continue after late resolve (AAF)", async () => {
    jest.useFakeTimers();
    try {
      let resolveLookup: (value: unknown) => void = () => undefined;
      mockedFindUnique.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLookup = resolve;
          })
      );
      const pending = tokenValidationService.validateAndUpdateToken("token-1");
      const assertion = expect(pending).rejects.toMatchObject({
        name: "TimeoutError",
        message: "validateAndUpdateToken token lookup timed out",
        timeoutMs: 30_000,
      });
      await jest.advanceTimersByTimeAsync(30_000);
      await assertion;

      resolveLookup(makeToken());
      await Promise.resolve();
      await Promise.resolve();
      expect(mockedAxios.get).not.toHaveBeenCalled();
      expect(mockedUpdate).not.toHaveBeenCalled();
      expect(mockedUpdateMany).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// validateAllActiveTokens
// ─────────────────────────────────────────────────────────────────────────────
describe("validateAllActiveTokens", () => {
  it("returns total:0 when no active tokens exist", async () => {
    mockedFindMany.mockResolvedValue([]);

    const result = await tokenValidationService.validateAllActiveTokens();

    expect(result.total).toBe(0);
    expect(result.valid).toBe(0);
    expect(result.invalid).toBe(0);
    expect(result.errors).toHaveLength(0);
  });

  it("correctly counts valid and invalid tokens in a batch", async () => {
    const batch = [
      { id: "t1", ownerType: "streamer", streamerId: "s1", viewerId: null },
      { id: "t2", ownerType: "viewer", streamerId: null, viewerId: "v1" },
    ];
    // First call returns batch, second call returns [] to end loop
    mockedFindMany.mockResolvedValueOnce(batch).mockResolvedValueOnce([]);

    // t1 → ACTIVE (valid), t2 → EXPIRED (invalid)
    mockedFindUnique
      .mockResolvedValueOnce(makeToken({ id: "t1", accessToken: "enc1" }))
      .mockResolvedValueOnce(
        makeToken({ id: "t2", accessToken: "enc2", status: TokenStatus.ACTIVE, failureCount: 0 })
      );

    mockedAxios.get
      .mockResolvedValueOnce({
        status: 200,
        data: { expires_in: 100, client_id: "c", login: "l", scopes: [], user_id: "u" },
      })
      .mockResolvedValueOnce({
        status: 401,
        data: { message: "Invalid access token" },
      });

    mockedUpdate.mockResolvedValue({});

    const result = await tokenValidationService.validateAllActiveTokens();

    expect(result.total).toBe(2);
    expect(result.valid).toBe(1);
    expect(result.invalid).toBe(1);
    expect(result.errors).toHaveLength(1);
  });

  it("counts transient failures separately and does not count them as invalid (H2)", async () => {
    const batch = [
      { id: "t1", ownerType: "streamer", streamerId: "s1", viewerId: null },
      { id: "t2", ownerType: "viewer", streamerId: null, viewerId: "v1" },
    ];
    mockedFindMany.mockResolvedValueOnce(batch).mockResolvedValueOnce([]);

    mockedFindUnique
      .mockResolvedValueOnce(makeToken({ id: "t1", accessToken: "enc1" }))
      .mockResolvedValueOnce(makeToken({ id: "t2", accessToken: "enc2" }));

    mockedAxios.get
      .mockResolvedValueOnce({
        status: 200,
        data: { expires_in: 100, client_id: "c", login: "l", scopes: [], user_id: "u" },
      })
      .mockResolvedValueOnce({ status: 500, data: {} });

    mockedUpdate.mockResolvedValue({});

    const result = await tokenValidationService.validateAllActiveTokens();

    expect(result.total).toBe(2);
    expect(result.valid).toBe(1);
    expect(result.invalid).toBe(0);
    expect(result.transient).toBe(1);
  });

  it("counts token as invalid and adds to errors when validateAndUpdateToken throws", async () => {
    const batch = [{ id: "t-err", ownerType: "streamer", streamerId: "s1", viewerId: null }];
    mockedFindMany.mockResolvedValueOnce(batch).mockResolvedValueOnce([]);

    // Make validateAndUpdateToken throw by making findUnique throw
    mockedFindUnique.mockRejectedValueOnce(new Error("DB connection error"));

    const result = await tokenValidationService.validateAllActiveTokens();

    expect(result.total).toBe(1);
    expect(result.invalid).toBe(1);
    // 拋錯另計 errored，供 job 區分已判定失效
    expect(result.errored).toBe(1);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0]).toContain("t-err");
  });

  // 分頁 findMany 卡死 LONG 逾時 throw 整批（job 記 failure
  // 釋放守衛），不進 workers、不回空統計假裝完成。
  it("throws TimeoutError (LONG) when page lookup hangs (AAF)", async () => {
    jest.useFakeTimers();
    try {
      mockedFindMany.mockImplementationOnce(() => new Promise(() => undefined));
      const pending = tokenValidationService.validateAllActiveTokens();
      const assertion = expect(pending).rejects.toMatchObject({
        name: "TimeoutError",
        message: "validateAllActiveTokens page lookup timed out",
        timeoutMs: 30_000,
      });
      await jest.advanceTimersByTimeAsync(30_000);
      await assertion;
      expect(mockedFindUnique).not.toHaveBeenCalled();
      expect(mockedAxios.get).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  // 只包分頁讀取、不包整支——axios 驗證花 40 秒（> LONG）
  // 仍正常完成，分辨整支包 LONG 的假綠。
  it("does not time out the whole run when validation itself takes over LONG (AAF)", async () => {
    jest.useFakeTimers();
    try {
      mockedFindMany
        .mockResolvedValueOnce([
          { id: "t1", ownerType: "streamer", streamerId: "s1", viewerId: null },
        ])
        .mockResolvedValueOnce([]);
      mockedFindUnique.mockResolvedValueOnce(makeToken({ id: "t1" }));
      mockedAxios.get.mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  status: 200,
                  data: { expires_in: 100, client_id: "c", login: "l", scopes: [], user_id: "u" },
                }),
              40_000
            )
          )
      );
      mockedUpdate.mockResolvedValue({});

      const pending = tokenValidationService.validateAllActiveTokens();
      // 40 秒 axios + worker 間 delay（預設 100ms）一併推進
      await jest.advanceTimersByTimeAsync(41_000);
      const result = await pending;

      expect(result.total).toBe(1);
      expect(result.valid).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  // 批次首查逾時設旗標中止——等其他 worker 收尾後才 throw，
  // 不再拿新 token；直接 rethrow 會在 30 秒就 reject（t2 未收尾）。
  it("aborts batch on lookup TimeoutError after other workers finish (AAF)", async () => {
    jest.useFakeTimers();
    const originalConcurrency = process.env.TOKEN_VALIDATION_CONCURRENCY;
    process.env.TOKEN_VALIDATION_CONCURRENCY = "2";
    try {
      mockedFindMany.mockResolvedValueOnce([
        { id: "t1", ownerType: "streamer", streamerId: "s1", viewerId: null },
        { id: "t2", ownerType: "streamer", streamerId: "s2", viewerId: null },
        { id: "t3", ownerType: "streamer", streamerId: "s3", viewerId: null },
      ]);
      // t1 首查卡死（30 秒逾時）；t2 首查正常、axios 40 秒才回
      mockedFindUnique
        .mockImplementationOnce(() => new Promise(() => undefined))
        .mockResolvedValueOnce(makeToken({ id: "t2" }));
      mockedAxios.get.mockImplementationOnce(
        () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  status: 200,
                  data: { expires_in: 100, client_id: "c", login: "l", scopes: [], user_id: "u" },
                }),
              40_000
            )
          )
      );
      mockedUpdate.mockResolvedValue({});

      let settled = false;
      const pending = tokenValidationService.validateAllActiveTokens();
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      const assertion = expect(pending).rejects.toMatchObject({
        name: "TimeoutError",
        timeoutMs: 30_000,
      });

      await jest.advanceTimersByTimeAsync(30_000);
      // t1 已逾時但 t2 未收尾，整批不得先 reject 釋放守衛
      expect(settled).toBe(false);

      // t2 axios 40 秒完成 + worker delay 一併推進
      await jest.advanceTimersByTimeAsync(11_000);
      await assertion;
      // t2 寫入有執行、t3 從未被查詢（旗標停拿新 token）
      expect(mockedUpdateMany).toHaveBeenCalledTimes(1);
      expect(mockedFindUnique).toHaveBeenCalledTimes(2);
      expect(mockedFindMany).toHaveBeenCalledTimes(1);
    } finally {
      process.env.TOKEN_VALIDATION_CONCURRENCY = originalConcurrency;
      jest.useRealTimers();
    }
  });

  // refresh owner 逾時同樣走批次旗標——等其他 worker 收尾後
  // 才 throw，不再拿新 token（t3 從未查詢）。
  it("aborts batch on refresh TimeoutError after other workers finish (AAO)", async () => {
    jest.useFakeTimers();
    const originalConcurrency = process.env.TOKEN_VALIDATION_CONCURRENCY;
    process.env.TOKEN_VALIDATION_CONCURRENCY = "2";
    try {
      mockedFindMany.mockResolvedValueOnce([
        { id: "t1", ownerType: "streamer", streamerId: "s1", viewerId: null },
        { id: "t2", ownerType: "streamer", streamerId: "s2", viewerId: null },
        { id: "t3", ownerType: "streamer", streamerId: "s3", viewerId: null },
      ]);
      mockedFindUnique
        .mockResolvedValueOnce(makeToken({ id: "t1", refreshToken: "enc-r1" }))
        .mockResolvedValueOnce(makeToken({ id: "t2" }));
      mockedAxios.get
        .mockResolvedValueOnce({ status: 401, data: { message: "Invalid access token" } })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) =>
              setTimeout(
                () =>
                  resolve({
                    status: 200,
                    data: { expires_in: 100, client_id: "c", login: "l", scopes: [], user_id: "u" },
                  }),
                40_000
              )
            )
        );
      mockedRefreshAndPersistToken.mockRejectedValueOnce(
        new TimeoutError("refreshAndPersistToken owner lookup timed out", 30_000)
      );
      mockedUpdate.mockResolvedValue({});

      let settled = false;
      const pending = tokenValidationService.validateAllActiveTokens();
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );
      const assertion = expect(pending).rejects.toMatchObject({
        name: "TimeoutError",
        timeoutMs: 30_000,
      });

      await jest.advanceTimersByTimeAsync(1_000);
      // t1 已逾時但 t2 未收尾，整批不得先 reject
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(41_000);
      await assertion;
      expect(mockedUpdateMany).toHaveBeenCalledTimes(1);
      expect(mockedFindUnique).toHaveBeenCalledTimes(2);
      expect(mockedRefreshAndPersistToken).toHaveBeenCalledTimes(1);
    } finally {
      process.env.TOKEN_VALIDATION_CONCURRENCY = originalConcurrency;
      jest.useRealTimers();
    }
  });

  it("uses positive TOKEN_VALIDATION_CONCURRENCY from env", async () => {
    const originalConcurrency = process.env.TOKEN_VALIDATION_CONCURRENCY;
    process.env.TOKEN_VALIDATION_CONCURRENCY = "2";

    const batch = [{ id: "t1", ownerType: "streamer", streamerId: "s1", viewerId: null }];
    mockedFindMany.mockResolvedValueOnce(batch).mockResolvedValueOnce([]);

    const validateSpy = jest
      .spyOn(tokenValidationService, "validateAndUpdateToken")
      .mockResolvedValue({
        isValid: true,
        status: TokenStatus.ACTIVE,
        message: "ok",
        shouldRetry: false,
        transient: false,
      });

    try {
      const result = await tokenValidationService.validateAllActiveTokens();
      expect(result).toEqual({
        total: 1,
        valid: 1,
        invalid: 0,
        transient: 0,
        errored: 0,
        errors: [],
      });
      expect(validateSpy).toHaveBeenCalledWith("t1");
    } finally {
      validateSpy.mockRestore();
      process.env.TOKEN_VALIDATION_CONCURRENCY = originalConcurrency;
    }
  });

  it("uses production default concurrency and executes delay branch when delay is positive", async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalDelay = process.env.TOKEN_VALIDATION_DELAY_MS;
    const originalConcurrency = process.env.TOKEN_VALIDATION_CONCURRENCY;

    process.env.NODE_ENV = "production";
    process.env.TOKEN_VALIDATION_DELAY_MS = "1";
    delete process.env.TOKEN_VALIDATION_CONCURRENCY;

    try {
      const ServiceConstructor = (
        tokenValidationService as unknown as {
          constructor: new () => {
            validateAllActiveTokens: () => Promise<{
              total: number;
              valid: number;
              invalid: number;
              transient: number;
              errors: string[];
            }>;
            validateAndUpdateToken: (tokenId: string) => Promise<{
              isValid: boolean;
              status: string;
              message: string;
              shouldRetry: boolean;
              transient: boolean;
            }>;
            getValidationConcurrencyLimit: () => number;
          };
        }
      ).constructor;

      const isolatedService = new ServiceConstructor();

      mockedFindMany
        .mockResolvedValueOnce([
          { id: "iso-1", ownerType: "streamer", streamerId: "s1", viewerId: null },
        ])
        .mockResolvedValueOnce([]);

      const validateSpy = jest.spyOn(isolatedService, "validateAndUpdateToken").mockResolvedValue({
        isValid: true,
        status: TokenStatus.ACTIVE,
        message: "ok",
        shouldRetry: false,
        transient: false,
      });
      const setTimeoutSpy = jest.spyOn(global, "setTimeout");

      expect(isolatedService.getValidationConcurrencyLimit()).toBe(3);

      const result = await isolatedService.validateAllActiveTokens();
      expect(result).toEqual({
        total: 1,
        valid: 1,
        invalid: 0,
        transient: 0,
        errored: 0,
        errors: [],
      });
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1);

      validateSpy.mockRestore();
      setTimeoutSpy.mockRestore();
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
      process.env.TOKEN_VALIDATION_DELAY_MS = originalDelay;
      if (originalConcurrency === undefined) {
        delete process.env.TOKEN_VALIDATION_CONCURRENCY;
      } else {
        process.env.TOKEN_VALIDATION_CONCURRENCY = originalConcurrency;
      }
    }
  });

  it("keeps only the latest 200 result errors", async () => {
    const batch = Array.from({ length: 201 }, (_, index) => ({
      id: `invalid-${index}`,
      ownerType: "streamer",
      streamerId: "s1",
      viewerId: null,
    }));
    mockedFindMany.mockResolvedValueOnce(batch).mockResolvedValueOnce([]);

    const validateSpy = jest
      .spyOn(tokenValidationService, "validateAndUpdateToken")
      .mockResolvedValue({
        isValid: false,
        status: TokenStatus.INVALID,
        message: "bad token",
        shouldRetry: false,
        transient: false,
      });

    try {
      const result = await tokenValidationService.validateAllActiveTokens();

      expect(result.total).toBe(201);
      expect(result.invalid).toBe(201);
      expect(result.errors).toHaveLength(200);
      expect(result.errors[0]).toContain("invalid-1");
      expect(result.errors[199]).toContain("invalid-200");
    } finally {
      validateSpy.mockRestore();
    }
  });

  it("keeps only the latest 200 thrown errors", async () => {
    const batch = Array.from({ length: 201 }, (_, index) => ({
      id: `throw-${index}`,
      ownerType: "viewer",
      streamerId: null,
      viewerId: "v1",
    }));
    mockedFindMany.mockResolvedValueOnce(batch).mockResolvedValueOnce([]);

    const validateSpy = jest
      .spyOn(tokenValidationService, "validateAndUpdateToken")
      .mockRejectedValue(new Error("boom"));

    try {
      const result = await tokenValidationService.validateAllActiveTokens();

      expect(result.total).toBe(201);
      expect(result.invalid).toBe(201);
      expect(result.errors).toHaveLength(200);
      expect(result.errors[0]).toContain("throw-1");
      expect(result.errors[199]).toContain("throw-200");
    } finally {
      validateSpy.mockRestore();
    }
  });

  it("formats thrown non-Error values as Unknown error", async () => {
    const batch = [{ id: "throw-unknown", ownerType: "viewer", streamerId: null, viewerId: "v1" }];
    mockedFindMany.mockResolvedValueOnce(batch).mockResolvedValueOnce([]);

    const validateSpy = jest
      .spyOn(tokenValidationService, "validateAndUpdateToken")
      .mockRejectedValue("raw-error");

    try {
      const result = await tokenValidationService.validateAllActiveTokens();

      expect(result.invalid).toBe(1);
      expect(result.errors[0]).toContain("Unknown error");
    } finally {
      validateSpy.mockRestore();
    }
  });

  it("awaits delay between validations when delay is greater than zero", async () => {
    const originalDelay = (
      tokenValidationService as unknown as { TOKEN_VALIDATION_DELAY_MS: number }
    ).TOKEN_VALIDATION_DELAY_MS;
    (
      tokenValidationService as unknown as { TOKEN_VALIDATION_DELAY_MS: number }
    ).TOKEN_VALIDATION_DELAY_MS = 1;
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");

    const batch = [{ id: "delayed-1", ownerType: "streamer", streamerId: "s1", viewerId: null }];
    mockedFindMany.mockResolvedValueOnce(batch).mockResolvedValueOnce([]);

    const validateSpy = jest
      .spyOn(tokenValidationService, "validateAndUpdateToken")
      .mockResolvedValue({
        isValid: true,
        status: TokenStatus.ACTIVE,
        message: "ok",
        shouldRetry: false,
        transient: false,
      });

    try {
      const result = await tokenValidationService.validateAllActiveTokens();
      expect(result.valid).toBe(1);
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1);
    } finally {
      validateSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      (
        tokenValidationService as unknown as { TOKEN_VALIDATION_DELAY_MS: number }
      ).TOKEN_VALIDATION_DELAY_MS = originalDelay;
    }
  });

  it("skips delay wait when delay is zero", async () => {
    const originalDelay = (
      tokenValidationService as unknown as { TOKEN_VALIDATION_DELAY_MS: number }
    ).TOKEN_VALIDATION_DELAY_MS;
    (
      tokenValidationService as unknown as { TOKEN_VALIDATION_DELAY_MS: number }
    ).TOKEN_VALIDATION_DELAY_MS = 0;
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");

    const batch = [{ id: "no-delay-1", ownerType: "streamer", streamerId: "s1", viewerId: null }];
    mockedFindMany.mockResolvedValueOnce(batch).mockResolvedValueOnce([]);

    const validateSpy = jest
      .spyOn(tokenValidationService, "validateAndUpdateToken")
      .mockResolvedValue({
        isValid: true,
        status: TokenStatus.ACTIVE,
        message: "ok",
        shouldRetry: false,
        transient: false,
      });

    try {
      const result = await tokenValidationService.validateAllActiveTokens();
      expect(result.valid).toBe(1);
      expect(setTimeoutSpy).not.toHaveBeenCalledWith(expect.any(Function), 0);
    } finally {
      validateSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      (
        tokenValidationService as unknown as { TOKEN_VALIDATION_DELAY_MS: number }
      ).TOKEN_VALIDATION_DELAY_MS = originalDelay;
    }
  });

  it("counts a corrupt-ciphertext token as both invalid and errored once", async () => {
    mockedFindMany.mockResolvedValueOnce([
      { id: "t-corrupt", ownerType: "streamer", streamerId: "s1", viewerId: null },
    ]);
    mockedFindUnique.mockResolvedValue(
      makeToken({
        id: "t-corrupt",
        accessToken: "enc-access",
        refreshToken: "known:corrupt-refresh",
      })
    );
    (decryptToken as jest.Mock).mockImplementation((t: string) => {
      if (t.includes("corrupt")) throw new Error("Token decryption failed");
      return `decrypted_${t}`;
    });
    mockedUpdateMany.mockResolvedValue({ count: 1 });

    const result = await tokenValidationService.validateAllActiveTokens();

    expect(result).toMatchObject({ total: 1, valid: 0, invalid: 1, errored: 1 });
  });

  it("keeps counting errored every round when the key fingerprint is unknown", async () => {
    const batch = [{ id: "t-key", ownerType: "streamer", streamerId: "s1", viewerId: null }];
    mockedFindUnique.mockResolvedValue(
      makeToken({ id: "t-key", accessToken: "enc-access", refreshToken: "unknown-key-refresh" })
    );
    (decryptToken as jest.Mock).mockImplementation((t: string) => {
      if (t.includes("unknown-key")) throw new Error("Token decryption failed");
      return `decrypted_${t}`;
    });

    // 批次小於分頁大小，第一頁後即結束，不打第二頁
    mockedFindMany.mockResolvedValueOnce(batch);
    const first = await tokenValidationService.validateAllActiveTokens();
    mockedFindMany.mockResolvedValueOnce(batch);
    const second = await tokenValidationService.validateAllActiveTokens();

    // 金鑰問題不標失效：兩輪都計 errored，警訊不消失
    expect(first).toMatchObject({ total: 1, invalid: 1, errored: 1 });
    expect(second).toMatchObject({ total: 1, invalid: 1, errored: 1 });
    expect(mockedUpdateMany).not.toHaveBeenCalled();
  });

  it("handles multiple batches correctly", async () => {
    // Simulate TOKEN_SCAN_BATCH_SIZE = 200 exactly filled → needs second query
    const firstBatch = Array.from({ length: 200 }, (_, i) => ({
      id: `t${i}`,
      ownerType: "streamer",
      streamerId: "s1",
      viewerId: null,
    }));
    const secondBatch: typeof firstBatch = [];

    mockedFindMany.mockResolvedValueOnce(firstBatch).mockResolvedValueOnce(secondBatch);

    // All tokens valid
    mockedFindUnique.mockResolvedValue(
      makeToken({ status: TokenStatus.ACTIVE, failureCount: 0, lastValidatedAt: null })
    );
    mockedAxios.get.mockResolvedValue({
      status: 200,
      data: { expires_in: 100, client_id: "c", login: "l", scopes: [], user_id: "u" },
    });
    mockedUpdate.mockResolvedValue({});

    const result = await tokenValidationService.validateAllActiveTokens();

    expect(result.total).toBe(200);
    expect(result.valid).toBe(200);
    expect(result.invalid).toBe(0);
    // keyset 分頁，第二批以 where.id.gt
    // 接續上一批最後一筆，不得退回 cursor/skip
    expect(mockedFindMany).toHaveBeenCalledTimes(2);
    const secondCall = mockedFindMany.mock.calls[1][0];
    expect(secondCall.where.id).toEqual({ gt: "t199" });
    expect(secondCall.cursor).toBeUndefined();
    expect(secondCall.skip).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// markTokenStatus
// ─────────────────────────────────────────────────────────────────────────────
describe("markTokenStatus", () => {
  it("calls prisma.twitchToken.update with the given status", async () => {
    mockedUpdate.mockResolvedValue({});

    await tokenValidationService.markTokenStatus("token-1", TokenStatus.REVOKED, "manual revoke");

    expect(mockedUpdate).toHaveBeenCalledWith({
      where: { id: "token-1" },
      data: {
        status: TokenStatus.REVOKED,
        failureCount: undefined,
      },
    });
    expect(logger.info).toHaveBeenCalled();
  });

  it("resets failureCount to 0 when marking as ACTIVE", async () => {
    mockedUpdate.mockResolvedValue({});

    await tokenValidationService.markTokenStatus("token-1", TokenStatus.ACTIVE);

    expect(mockedUpdate).toHaveBeenCalledWith({
      where: { id: "token-1" },
      data: {
        status: TokenStatus.ACTIVE,
        failureCount: 0,
      },
    });
  });

  it("does not set failureCount when marking as EXPIRED", async () => {
    mockedUpdate.mockResolvedValue({});

    await tokenValidationService.markTokenStatus("token-1", TokenStatus.EXPIRED);

    expect(mockedUpdate).toHaveBeenCalledWith({
      where: { id: "token-1" },
      data: {
        status: TokenStatus.EXPIRED,
        failureCount: undefined,
      },
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// getTokensNeedingRefresh
// ─────────────────────────────────────────────────────────────────────────────
describe("getTokensNeedingRefresh", () => {
  it("returns expired tokens with refresh tokens", async () => {
    const expiredTokens = [
      { id: "exp-1", ownerType: "streamer", refreshToken: "rt1", streamerId: "s1", viewerId: null },
      { id: "exp-2", ownerType: "viewer", refreshToken: "rt2", streamerId: null, viewerId: "v1" },
    ];
    mockedFindMany.mockResolvedValue(expiredTokens);

    const result = await tokenValidationService.getTokensNeedingRefresh();

    expect(mockedFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: TokenStatus.EXPIRED,
          refreshToken: { not: null },
        }),
      })
    );
    expect(result).toHaveLength(2);
    expect(result[0]!.id).toBe("exp-1");
  });

  it("passes failureCount lt MAX_FAILURE_COUNT (3) as filter", async () => {
    mockedFindMany.mockResolvedValue([]);

    await tokenValidationService.getTokensNeedingRefresh();

    expect(mockedFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          failureCount: { lt: 3 },
        }),
      })
    );
  });

  it("returns empty array when no tokens need refresh", async () => {
    mockedFindMany.mockResolvedValue([]);

    const result = await tokenValidationService.getTokensNeedingRefresh();

    expect(result).toHaveLength(0);
  });

  // findMany 卡死 SHORT 逾時 throw，不回空清單假裝無需刷新
  it("throws TimeoutError (SHORT) when findMany hangs", async () => {
    jest.useFakeTimers();
    try {
      mockedFindMany.mockImplementationOnce(() => new Promise(() => undefined));
      const pending = tokenValidationService.getTokensNeedingRefresh();
      const assertion = expect(pending).rejects.toMatchObject({
        name: "TimeoutError",
        message: "getTokensNeedingRefresh timed out",
        timeoutMs: 5_000,
      });
      await jest.advanceTimersByTimeAsync(5_000);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  it("falls back to default take=500 when refresh limit is invalid", async () => {
    const originalLimit = (
      tokenValidationService as unknown as { TOKENS_NEEDING_REFRESH_LIMIT: number }
    ).TOKENS_NEEDING_REFRESH_LIMIT;
    (
      tokenValidationService as unknown as { TOKENS_NEEDING_REFRESH_LIMIT: number }
    ).TOKENS_NEEDING_REFRESH_LIMIT = 0;
    mockedFindMany.mockResolvedValue([]);

    try {
      await tokenValidationService.getTokensNeedingRefresh();

      expect(mockedFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 500,
        })
      );
    } finally {
      (
        tokenValidationService as unknown as { TOKENS_NEEDING_REFRESH_LIMIT: number }
      ).TOKENS_NEEDING_REFRESH_LIMIT = originalLimit;
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// getTokenStats
// ─────────────────────────────────────────────────────────────────────────────
describe("getTokenStats", () => {
  it("returns a record mapping status to count", async () => {
    mockedGroupBy.mockResolvedValue([
      { status: "active", _count: { status: 10 } },
      { status: "expired", _count: { status: 3 } },
      { status: "revoked", _count: { status: 1 } },
    ]);

    const result = await tokenValidationService.getTokenStats();

    expect(result).toEqual({ active: 10, expired: 3, revoked: 1 });
  });

  it("calls groupBy with correct arguments", async () => {
    mockedGroupBy.mockResolvedValue([]);

    await tokenValidationService.getTokenStats();

    expect(mockedGroupBy).toHaveBeenCalledWith({
      by: ["status"],
      _count: { status: true },
    });
  });

  it("returns empty object when no tokens exist", async () => {
    mockedGroupBy.mockResolvedValue([]);

    const result = await tokenValidationService.getTokenStats();

    expect(result).toEqual({});
  });

  // groupBy 卡死 SHORT 逾時 throw，不回空統計假裝健康
  it("throws TimeoutError (SHORT) when groupBy hangs", async () => {
    jest.useFakeTimers();
    try {
      mockedGroupBy.mockImplementationOnce(() => new Promise(() => undefined));
      const pending = tokenValidationService.getTokenStats();
      const assertion = expect(pending).rejects.toMatchObject({
        name: "TimeoutError",
        message: "getTokenStats timed out",
        timeoutMs: 5_000,
      });
      await jest.advanceTimersByTimeAsync(5_000);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// recoverInvalidTokensWithRefresh (one-off fix)
// ─────────────────────────────────────────────────────────────────────────────
describe("recoverInvalidTokensWithRefresh", () => {
  it("refreshes invalid tokens with a refresh token and reports the counts", async () => {
    mockedFindMany.mockResolvedValue([
      { id: "t1", refreshToken: "enc-r1" },
      { id: "t2", refreshToken: "enc-r2" },
      { id: "t3", refreshToken: "enc-r3" },
    ]);
    mockedRefreshAndPersistToken
      .mockResolvedValueOnce({ accessToken: "new-a1", expiresIn: 14400 })
      .mockRejectedValueOnce(new RefreshTokenInvalidError())
      .mockRejectedValueOnce(new Error("Failed to refresh access token"));

    const result = await tokenValidationService.recoverInvalidTokensWithRefresh();

    expect(result).toEqual({ total: 3, recovered: 1, stillInvalid: 1, skipped: 1 });
    expect(mockedFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: TokenStatus.INVALID, refreshToken: { not: null } },
      })
    );
  });

  it("returns zero counts when there is nothing to recover", async () => {
    mockedFindMany.mockResolvedValue([]);

    const result = await tokenValidationService.recoverInvalidTokensWithRefresh();

    expect(result).toEqual({ total: 0, recovered: 0, stillInvalid: 0, skipped: 0 });
    expect(mockedRefreshAndPersistToken).not.toHaveBeenCalled();
  });

  // 開頭 findMany 卡死 SHORT 逾時 throw（路由 500、尚無寫入）；
  // 逾時後才回來也不得在背景旋轉 refresh token。
  it("throws TimeoutError (SHORT) when lookup hangs and does not refresh after late resolve (AAF)", async () => {
    jest.useFakeTimers();
    try {
      let resolveLookup: (value: unknown) => void = () => undefined;
      mockedFindMany.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLookup = resolve;
          })
      );
      const pending = tokenValidationService.recoverInvalidTokensWithRefresh();
      const assertion = expect(pending).rejects.toMatchObject({
        name: "TimeoutError",
        message: "recoverInvalidTokensWithRefresh lookup timed out",
        timeoutMs: 5_000,
      });
      await jest.advanceTimersByTimeAsync(5_000);
      await assertion;

      resolveLookup([{ id: "t1", refreshToken: "enc-r1" }]);
      await Promise.resolve();
      await Promise.resolve();
      expect(mockedRefreshAndPersistToken).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  // 一般 refresh 失敗放中間仍續跑（skipped 不中止）。
  it("continues after a generic refresh failure in the middle (AAO)", async () => {
    mockedFindMany.mockResolvedValue([
      { id: "t1", refreshToken: "enc-r1" },
      { id: "t2", refreshToken: "enc-r2" },
      { id: "t3", refreshToken: "enc-r3" },
    ]);
    mockedRefreshAndPersistToken
      .mockRejectedValueOnce(new Error("Failed to refresh access token"))
      .mockResolvedValueOnce({ accessToken: "new-a2", expiresIn: 14400 })
      .mockRejectedValueOnce(new RefreshTokenInvalidError());

    const result = await tokenValidationService.recoverInvalidTokensWithRefresh();

    expect(result).toEqual({ total: 3, recovered: 1, stillInvalid: 1, skipped: 1 });
    expect(mockedRefreshAndPersistToken).toHaveBeenCalledTimes(3);
  });

  // 逾時／基礎設施 DB 錯誤中止整輪，後面的 token 不再刷新，
  // 中止前統計記 log（recovered=1）。
  it.each([
    ["TimeoutError", new TimeoutError("refreshAndPersistToken owner lookup timed out", 30_000)],
    ["infrastructure 55P03", Object.assign(new Error("lock"), { code: "55P03" })],
  ])("aborts the whole run on %s and does not refresh the rest (AAO)", async (_label, failure) => {
    mockedFindMany.mockResolvedValue([
      { id: "t1", refreshToken: "enc-r1" },
      { id: "t2", refreshToken: "enc-r2" },
      { id: "t3", refreshToken: "enc-r3" },
    ]);
    mockedRefreshAndPersistToken
      .mockResolvedValueOnce({ accessToken: "new-a1", expiresIn: 14400 })
      .mockRejectedValueOnce(failure);

    await expect(tokenValidationService.recoverInvalidTokensWithRefresh()).rejects.toBe(failure);
    expect(mockedRefreshAndPersistToken).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith(
      "Token Validation",
      "Recover invalid tokens aborted",
      expect.objectContaining({ processed: 1, total: 3, recovered: 1 })
    );
  });

  // 防重入：同步連呼只查一次清單、共用同一輪結果；完成後
  // 守衛清除，第三次重查。
  it("joins the in-flight run instead of starting a second one (AAO)", async () => {
    let resolveLookup: (value: unknown) => void = () => undefined;
    mockedFindMany.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLookup = resolve;
        })
    );

    const first = tokenValidationService.recoverInvalidTokensWithRefresh();
    const second = tokenValidationService.recoverInvalidTokensWithRefresh();
    expect(mockedFindMany).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "Token Validation",
      "Recover invalid tokens already running, joining",
      expect.objectContaining({ startedAt: expect.any(String) })
    );

    resolveLookup([]);
    await expect(first).resolves.toEqual({ total: 0, recovered: 0, stillInvalid: 0, skipped: 0 });
    await expect(second).resolves.toEqual({ total: 0, recovered: 0, stillInvalid: 0, skipped: 0 });

    mockedFindMany.mockResolvedValueOnce([]);
    await tokenValidationService.recoverInvalidTokensWithRefresh();
    expect(mockedFindMany).toHaveBeenCalledTimes(2);
  });

  // 防重入：進行中失敗時加入者同樣 reject，守衛清除後可重跑。
  it("rejects joiners when the in-flight run fails, then allows a rerun (AAO)", async () => {
    const failure = new Error("lookup failed");
    mockedFindMany.mockRejectedValueOnce(failure);

    const first = tokenValidationService.recoverInvalidTokensWithRefresh();
    const second = tokenValidationService.recoverInvalidTokensWithRefresh();
    await expect(first).rejects.toBe(failure);
    await expect(second).rejects.toBe(failure);
    expect(mockedFindMany).toHaveBeenCalledTimes(1);

    mockedFindMany.mockResolvedValueOnce([]);
    await expect(tokenValidationService.recoverInvalidTokensWithRefresh()).resolves.toEqual({
      total: 0,
      recovered: 0,
      stillInvalid: 0,
      skipped: 0,
    });
    expect(mockedFindMany).toHaveBeenCalledTimes(2);
  });
});
