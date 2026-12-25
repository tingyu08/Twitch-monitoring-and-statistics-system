/**
 * Tests for the shared token-refresh helper (Round 3 review, stage P).
 */
jest.mock("../../db/prisma", () => ({
  prisma: {
    twitchToken: {
      update: jest.fn(),
      updateMany: jest.fn(),
      findUnique: jest.fn(),
    },
  },
}));

jest.mock("../../utils/twitch-oauth.client", () => ({
  TwitchOAuthClient: jest.fn().mockImplementation(() => ({
    // Lazy wrapper: the client is constructed at module load, before
    // `mockRefreshAccessToken` below is initialized.
    refreshAccessToken: (...args: unknown[]) => mockRefreshAccessToken(...args),
  })),
}));

jest.mock("../../utils/crypto.utils", () => ({
  decryptToken: jest.fn((t: string) => `dec:${t}`),
  encryptToken: jest.fn((t: string) => `enc:${t}`),
}));

const mockRevokePlain = jest.fn().mockResolvedValue(undefined);
jest.mock("../twitch-token-revocation", () => ({
  revokeRefreshedTokensAfterRowDeleted: (...args: unknown[]) => mockRevokePlain(...args),
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import { prisma } from "../../db/prisma";
import { refreshAndPersistToken, isRefreshTokenInvalidError } from "../token-refresh";
import { RefreshTokenInvalidError, TokenRevokedError } from "../../utils/errors";
import { logger } from "../../utils/logger";

const mockRefreshAccessToken = jest.fn();

describe("refreshAndPersistToken (H2)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRefreshAccessToken.mockResolvedValue({
      access_token: "new-access",
      refresh_token: "new-refresh",
      expires_in: 14400,
    });
    (prisma.twitchToken.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      streamerId: "s1",
      viewerId: "v1",
      status: "active",
      refreshToken: "enc-refresh",
    });
  });

  it("persists the new pair, resets failureCount and writes expiresAt", async () => {
    const result = await refreshAndPersistToken("token-1", "enc-refresh");

    expect(mockRefreshAccessToken).toHaveBeenCalledWith("dec:enc-refresh");
    expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith({
      where: { id: "token-1", refreshToken: "enc-refresh", status: { not: "revoked" } },
      data: {
        accessToken: "enc:new-access",
        refreshToken: "enc:new-refresh",
        status: "active",
        failureCount: 0,
        expiresAt: expect.any(Date),
        // WI（QUA-4）：落庫統一補 lastValidatedAt，updatedAt 交給 Prisma @updatedAt
        lastValidatedAt: expect.any(Date),
      },
    });
    // expiresAt is now + expires_in (4h), not the stale value from before.
    const written = (prisma.twitchToken.updateMany as jest.Mock).mock.calls[0][0].data
      .expiresAt as Date;
    expect(written.getTime()).toBeGreaterThan(Date.now() + 3 * 3600 * 1000);
    expect(written.getTime()).toBeLessThanOrEqual(Date.now() + 4 * 3600 * 1000 + 5000);
    expect(result).toEqual({ accessToken: "new-access", expiresIn: 14400 });
  });

  // 第 6 輪審查 GK：列已被登出/刪帳刪除時撤銷新 token 並拋錯
  it("revokes new tokens and throws when the row was deleted during refresh", async () => {
    (prisma.twitchToken.findUnique as jest.Mock)
      .mockResolvedValueOnce({
        streamerId: "s1",
        viewerId: "v1",
        status: "active",
        refreshToken: "enc-refresh",
      })
      .mockResolvedValue(null);
    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toThrow(/revoked/);
    expect(mockRevokePlain).toHaveBeenCalledWith("new-access", "new-refresh", {
      streamerId: "s1",
      viewerId: "v1",
    });
  });

  // AAO：owner 查詢卡死 LONG 逾時，在呼叫 Twitch 前拋出不旋轉；
  // 晚到 resolve 也不得補跑刷新/寫入。
  it("throws TimeoutError (LONG) when owner lookup hangs and never rotates (AAO)", async () => {
    jest.useFakeTimers();
    try {
      let resolveLookup: (value: unknown) => void = () => undefined;
      (prisma.twitchToken.findUnique as jest.Mock).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLookup = resolve;
          })
      );
      let settled = false;
      const pending = refreshAndPersistToken("token-1", "enc-refresh");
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
        message: "refreshAndPersistToken owner lookup timed out",
        timeoutMs: 30_000,
      });
      await jest.advanceTimersByTimeAsync(29_999);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await assertion;

      resolveLookup({ streamerId: "s1", viewerId: "v1" });
      await Promise.resolve();
      await Promise.resolve();
      expect(mockRefreshAccessToken).not.toHaveBeenCalled();
      expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  // AAO：owner 查詢非逾時 DB 錯誤（鎖表 55P03／池逾時）同樣在
  // 旋轉前中止——查詢失敗時 persist 多半也失敗，先旋轉會丟 pair。
  it.each([
    ["lock timeout 55P03", Object.assign(new Error("lock"), { code: "55P03" })],
    ["pool acquire timeout", new Error("timeout exceeded when trying to connect")],
  ])("does not rotate when owner lookup fails: %s (AAO)", async (_label, failure) => {
    (prisma.twitchToken.findUnique as jest.Mock).mockRejectedValueOnce(failure);

    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toBe(failure);
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
  });

  // AAO：查詢成功但列已消失（owner=null）維持續行，count=0 撤銷
  // 路徑以 owner=null 呼叫（只撤 access）。
  it("still refreshes with owner=null when the row is already gone (AAO)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue(null);

    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toThrow(/revoked/);
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
    expect(mockRevokePlain).toHaveBeenCalledWith("new-access", "new-refresh", null);
  });

  // AAR：列已被手動 REVOKED，刷新前 throw 不旋轉（recover 長跑
  // 期間被 revoke 的顆直接 skipped，不被 persist 蓋回 ACTIVE）。
  it("throws TokenRevokedError before rotating when the row is revoked (AAR)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      streamerId: "s1",
      viewerId: "v1",
      status: "revoked",
      refreshToken: "enc-refresh",
    });
    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toBeInstanceOf(
      TokenRevokedError
    );
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
  });

  // AAR：列上 refresh 已被別路徑換新，改用列上當下值刷新，
  // 不拿呼叫端舊值換 400（沿用模式兩並行請求都成功）。
  it("refreshes with the row's current refresh token, not the caller's stale one (AAR)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      streamerId: "s1",
      viewerId: "v1",
      status: "active",
      refreshToken: "enc-newer",
    });
    const result = await refreshAndPersistToken("token-1", "enc-refresh");
    expect(mockRefreshAccessToken).toHaveBeenCalledWith("dec:enc-newer");
    expect(result.accessToken).toBe("new-access");
  });

  // AAR：persist superseded（刷新期間別路徑落庫）不寫不撤，
  // 正常回傳 access。
  it("returns the access token without revoking when superseded during refresh (AAR)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock)
      .mockResolvedValueOnce({
        streamerId: "s1",
        viewerId: "v1",
        status: "active",
        refreshToken: "enc-refresh",
      })
      .mockResolvedValue({ status: "active", refreshToken: "enc-other" });
    const result = await refreshAndPersistToken("token-1", "enc-refresh");
    expect(result.accessToken).toBe("new-access");
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
    expect(mockRevokePlain).not.toHaveBeenCalled();
  });

  // AAR：刷新期間被手動 REVOKED，persist 撤 pair 後 throw 型別化錯誤。
  it("revokes and throws TokenRevokedError when revoked during refresh (AAR)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock)
      .mockResolvedValueOnce({
        streamerId: "s1",
        viewerId: "v1",
        status: "active",
        refreshToken: "enc-refresh",
      })
      .mockResolvedValue({ status: "revoked", refreshToken: "enc-refresh" });
    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toBeInstanceOf(
      TokenRevokedError
    );
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
    expect(mockRevokePlain).toHaveBeenCalledWith("new-access", "new-refresh", {
      streamerId: "s1",
      viewerId: "v1",
    });
  });

  // 第 6 輪審查 ABS：Twitch refresh 沿用/輪替未實測，成功 log 附
  // refreshReused 布林供日後確認；只記布林，絕不記新舊 token 明文。
  // 比對對象是實際送出的明文（dec:enc-refresh），不是參數密文。
  it("logs refreshReused=false when Twitch rotates the refresh token (ABS)", async () => {
    await refreshAndPersistToken("token-1", "enc-refresh");
    expect(logger.info).toHaveBeenCalledWith(
      "Token Refresh",
      expect.stringContaining("refreshReused=false")
    );
    const logged = JSON.stringify((logger.info as jest.Mock).mock.calls);
    expect(logged).not.toContain("dec:enc-refresh");
    expect(logged).not.toContain("new-refresh");
  });

  it("logs refreshReused=true when Twitch reuses the refresh token (ABS)", async () => {
    mockRefreshAccessToken.mockResolvedValue({
      access_token: "new-access",
      refresh_token: "dec:enc-refresh",
      expires_in: 14400,
    });
    await refreshAndPersistToken("token-1", "enc-refresh");
    expect(logger.info).toHaveBeenCalledWith(
      "Token Refresh",
      expect.stringContaining("refreshReused=true")
    );
    expect(JSON.stringify((logger.info as jest.Mock).mock.calls)).not.toContain("dec:enc-refresh");
  });

  it("logs refreshReused=unknown when the response has no refresh token (ABS)", async () => {
    mockRefreshAccessToken.mockResolvedValue({
      access_token: "new-access",
      refresh_token: "",
      expires_in: 14400,
    });
    await refreshAndPersistToken("token-1", "enc-refresh");
    expect(logger.info).toHaveBeenCalledWith(
      "Token Refresh",
      expect.stringContaining("refreshReused=unknown")
    );
  });

  it("does not touch the DB when the refresh call fails", async () => {
    mockRefreshAccessToken.mockRejectedValue(new Error("Failed to refresh access token"));

    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toThrow(
      "Failed to refresh access token"
    );
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
  });
});

describe("isRefreshTokenInvalidError (H2)", () => {
  it("is true only for RefreshTokenInvalidError, not matching message text (VK)", () => {
    expect(isRefreshTokenInvalidError(new RefreshTokenInvalidError())).toBe(true);
    // 同文案的一般 Error 不算：判斷靠型別、不靠子字串
    expect(
      isRefreshTokenInvalidError(
        new Error("Refresh token is invalid or expired. User needs to re-authenticate.")
      )
    ).toBe(false);
    expect(isRefreshTokenInvalidError(new Error("Failed to refresh access token"))).toBe(false);
    expect(isRefreshTokenInvalidError(new Error("socket hang up"))).toBe(false);
    expect(isRefreshTokenInvalidError(null)).toBe(false);
  });
});
