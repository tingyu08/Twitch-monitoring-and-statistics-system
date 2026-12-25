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
import { RefreshTokenInvalidError } from "../../utils/errors";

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
    });
  });

  it("persists the new pair, resets failureCount and writes expiresAt", async () => {
    const result = await refreshAndPersistToken("token-1", "enc-refresh");

    expect(mockRefreshAccessToken).toHaveBeenCalledWith("dec:enc-refresh");
    expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith({
      where: { id: "token-1" },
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
    (prisma.twitchToken.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toThrow(/revoked/);
    expect(mockRevokePlain).toHaveBeenCalledWith("new-access", "new-refresh", {
      streamerId: "s1",
      viewerId: "v1",
    });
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
