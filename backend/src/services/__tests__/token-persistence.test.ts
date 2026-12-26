/**
 * 落庫統一欄位 + 世代守衛矩陣。
 * 世代認 refresh 明文集合、密文只當 CAS：沿用（明文同、密文換）
 * 照常落庫，輪替後舊路徑 superseded 不寫不撤，missing/revoked
 * 才撤新 pair。mock 密文格式 "<prefix>:<plain>"，無冒號視為解不開。
 */

jest.mock("../../db/prisma", () => ({
  prisma: { twitchToken: { findUnique: jest.fn(), updateMany: jest.fn() } },
}));
jest.mock("../../utils/crypto.utils", () => ({
  encryptToken: jest.fn((t: string) => `enc:${t}`),
  decryptToken: jest.fn((t: string) => {
    const idx = t.indexOf(":");
    if (idx < 0) throw new Error("bad ciphertext");
    return t.slice(idx + 1);
  }),
}));
const mockRetry = jest.fn((fn: () => Promise<unknown>) => fn());
jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: (...args: unknown[]) =>
    (mockRetry as (...a: unknown[]) => unknown)(...args),
}));
const mockRevoke = jest.fn().mockResolvedValue(undefined);
jest.mock("../twitch-token-revocation", () => ({
  revokeRefreshedTokensAfterRowDeleted: (...args: unknown[]) => mockRevoke(...args),
}));
jest.mock("../../utils/logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
const mockOnRefresh = jest.fn();
const mockOnRefreshFailure = jest.fn();
jest.mock("../../utils/esm-import", () => ({
  importTwurpleAuth: jest.fn(async () => ({
    RefreshingAuthProvider: jest.fn().mockImplementation(() => ({
      onRefresh: mockOnRefresh,
      onRefreshFailure: mockOnRefreshFailure,
      addUserForToken: jest.fn(),
    })),
  })),
}));

import { omitUndefined } from "../../utils/omit-undefined";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { markTokenInvalidIfCurrent, persistRefreshedToken } from "../token-persistence";
import { createRefreshingAuthProvider } from "../twitch-auth-provider";

const findUnique = prisma.twitchToken.findUnique as jest.Mock;
const updateMany = prisma.twitchToken.updateMany as jest.Mock;
const row = (status: string, refreshToken: string | null) => ({ status, refreshToken });

describe("persistRefreshedToken", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRetry.mockImplementation((fn: () => Promise<unknown>) => fn());
    findUnique.mockResolvedValue(row("active", "cipher:r0"));
    updateMany.mockResolvedValue({ count: 1 });
  });

  it("writes the unified field set with ciphertext CAS + not-revoked guard", async () => {
    const outcome = await persistRefreshedToken(
      "t1",
      { accessToken: "a", refreshToken: "r1", expiresIn: 3600 },
      { streamerId: "s1", viewerId: null },
      { knownRefreshTokens: new Set(["r0"]) }
    );
    expect(outcome).toBe("applied");
    expect(mockRetry).toHaveBeenCalled();
    const arg = updateMany.mock.calls[0][0];
    expect(arg.where).toEqual({
      id: "t1",
      refreshToken: "cipher:r0",
      status: { not: "revoked" },
    });
    expect(Object.keys(arg.data).sort()).toEqual(
      [
        "accessToken",
        "expiresAt",
        "failureCount",
        "lastValidatedAt",
        "refreshToken",
        "status",
      ].sort()
    );
    expect(arg.data).toMatchObject({
      accessToken: "enc:a",
      refreshToken: "enc:r1",
      status: "active",
      failureCount: 0,
    });
    expect(arg.data.expiresAt.getTime()).toBeGreaterThan(Date.now() + 3500 * 1000);
    expect(arg.data.lastValidatedAt).toEqual(expect.any(Date));
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it("missing refreshToken does not overwrite, missing expiresIn nulls expiresAt", async () => {
    await persistRefreshedToken("t1", { accessToken: "a" }, null, {
      knownRefreshTokens: new Set(["r0"]),
    });
    const data = updateMany.mock.calls[0][0].data;
    expect(data.refreshToken).toBeUndefined();
    expect(data.expiresAt).toBeNull();
  });

  it("reuse mode: same plaintext under new ciphertext still applies (AAR)", async () => {
    findUnique.mockResolvedValue(row("invalid", "reencrypted:r0"));
    const outcome = await persistRefreshedToken(
      "t1",
      { accessToken: "a", refreshToken: "r0", expiresIn: 60 },
      null,
      { knownRefreshTokens: new Set(["r0"]) }
    );
    expect(outcome).toBe("applied");
    expect(updateMany.mock.calls[0][0].where.refreshToken).toBe("reencrypted:r0");
  });

  it("missing row: onPairRevoking runs before revoking (AAR)", async () => {
    findUnique.mockResolvedValue(null);
    const order: string[] = [];
    mockRevoke.mockImplementation(async () => {
      order.push("revoke");
    });
    const outcome = await persistRefreshedToken(
      "t1",
      { accessToken: "a", refreshToken: "r1", expiresIn: 10 },
      { twitchUserId: "u1" },
      { knownRefreshTokens: new Set(["r0"]), onPairRevoking: () => order.push("onPairRevoking") }
    );
    expect(outcome).toBe("missing");
    expect(order).toEqual(["onPairRevoking", "revoke"]);
    expect(mockRevoke).toHaveBeenCalledWith("a", "r1", { twitchUserId: "u1" });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("revoked row: does not write ACTIVE back, revokes the new pair (AAR)", async () => {
    findUnique.mockResolvedValue(row("revoked", "cipher:r0"));
    const onPairRevoking = jest.fn();
    const outcome = await persistRefreshedToken(
      "t1",
      { accessToken: "a", refreshToken: "r1" },
      { streamerId: "s1" },
      { knownRefreshTokens: new Set(["r0"]), onPairRevoking }
    );
    expect(outcome).toBe("revoked");
    expect(updateMany).not.toHaveBeenCalled();
    expect(onPairRevoking).toHaveBeenCalledTimes(1);
    expect(mockRevoke).toHaveBeenCalledWith("a", "r1", { streamerId: "s1" });
  });

  it("superseded by another path: neither writes nor revokes (AAR)", async () => {
    findUnique.mockResolvedValue(row("active", "cipher:r-other"));
    const onPairRevoking = jest.fn();
    const outcome = await persistRefreshedToken(
      "t1",
      { accessToken: "a", refreshToken: "r1" },
      { streamerId: "s1" },
      { knownRefreshTokens: new Set(["r0"]), onPairRevoking }
    );
    expect(outcome).toBe("superseded");
    expect(updateMany).not.toHaveBeenCalled();
    expect(onPairRevoking).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it("undecryptable row refresh is superseded, not overwritten (AAR)", async () => {
    findUnique.mockResolvedValue(row("active", "badcipher"));
    const outcome = await persistRefreshedToken("t1", { accessToken: "a" }, null, {
      knownRefreshTokens: new Set(["r0"]),
    });
    expect(outcome).toBe("superseded");
    expect(updateMany).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it("CAS count=0 re-reads and reclassifies as superseded (AAR)", async () => {
    findUnique
      .mockResolvedValueOnce(row("active", "cipher:r0"))
      .mockResolvedValueOnce(row("active", "cipher:r-other"));
    updateMany.mockResolvedValue({ count: 0 });
    const outcome = await persistRefreshedToken(
      "t1",
      { accessToken: "a", refreshToken: "r1" },
      null,
      { knownRefreshTokens: new Set(["r0"]) }
    );
    expect(outcome).toBe("superseded");
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it("CAS count=0 then still current applies on re-read (AAR)", async () => {
    updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const outcome = await persistRefreshedToken(
      "t1",
      { accessToken: "a", refreshToken: "r1" },
      null,
      { knownRefreshTokens: new Set(["r0"]) }
    );
    expect(outcome).toBe("applied");
    expect(updateMany).toHaveBeenCalledTimes(2);
  });

  it("retry after commit-then-error recognizes own cipher, no rewrite/revoke (AAR)", async () => {
    mockRetry.mockImplementation(async (fn: () => Promise<unknown>) => {
      try {
        return await fn();
      } catch {
        return fn();
      }
    });
    findUnique
      .mockResolvedValueOnce(row("active", "cipher:r0"))
      .mockResolvedValueOnce(row("active", "enc:r1"));
    updateMany.mockRejectedValueOnce(new Error("connection lost after commit"));
    const outcome = await persistRefreshedToken(
      "t1",
      { accessToken: "a", refreshToken: "r1" },
      null,
      { knownRefreshTokens: new Set(["r0"]) }
    );
    expect(outcome).toBe("applied");
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it("retry finding own cipher under REVOKED does not flip back to ACTIVE (AAR)", async () => {
    mockRetry.mockImplementation(async (fn: () => Promise<unknown>) => {
      try {
        return await fn();
      } catch {
        return fn();
      }
    });
    findUnique
      .mockResolvedValueOnce(row("active", "cipher:r0"))
      .mockResolvedValueOnce(row("revoked", "enc:r1"));
    updateMany.mockRejectedValueOnce(new Error("connection lost after commit"));
    const outcome = await persistRefreshedToken(
      "t1",
      { accessToken: "a", refreshToken: "r1" },
      { streamerId: "s1" },
      { knownRefreshTokens: new Set(["r0"]) }
    );
    expect(outcome).toBe("revoked");
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(mockRevoke).toHaveBeenCalledWith("a", "r1", { streamerId: "s1" });
  });
});

describe("markTokenInvalidIfCurrent (AAR)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    findUnique.mockResolvedValue(row("active", "cipher:r0"));
    updateMany.mockResolvedValue({ count: 1 });
  });

  it("marks INVALID with failureCount when the failed refresh is still current", async () => {
    const outcome = await markTokenInvalidIfCurrent("t1", new Set(["r0"]), 3);
    expect(outcome).toBe("applied");
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "t1", refreshToken: "cipher:r0", status: { not: "revoked" } },
      data: { status: "invalid", failureCount: 3 },
    });
  });

  it("does not mark when another path already refreshed (rotation)", async () => {
    findUnique.mockResolvedValue(row("active", "cipher:r-new"));
    const outcome = await markTokenInvalidIfCurrent("t1", new Set(["r0"]), 3);
    expect(outcome).toBe("superseded");
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("reuse mode: same dead plaintext under new ciphertext still marks", async () => {
    findUnique.mockResolvedValue(row("active", "reencrypted:r0"));
    const outcome = await markTokenInvalidIfCurrent("t1", new Set(["r0"]));
    expect(outcome).toBe("applied");
    expect(updateMany.mock.calls[0][0].data).toEqual({
      status: "invalid",
      failureCount: undefined,
    });
  });

  it("does not overwrite manual REVOKED or resurrect a missing row", async () => {
    findUnique.mockResolvedValueOnce(row("revoked", "cipher:r0"));
    await expect(markTokenInvalidIfCurrent("t1", new Set(["r0"]))).resolves.toBe("revoked");
    findUnique.mockResolvedValueOnce(null);
    await expect(markTokenInvalidIfCurrent("t1", new Set(["r0"]))).resolves.toBe("missing");
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("null known value marks only rows still without a refresh token", async () => {
    findUnique.mockResolvedValueOnce(row("active", null));
    await expect(markTokenInvalidIfCurrent("t1", new Set([null]))).resolves.toBe("applied");
    expect(updateMany.mock.calls[0][0].where.refreshToken).toBeNull();
    findUnique.mockResolvedValueOnce(row("active", "cipher:r-new"));
    await expect(markTokenInvalidIfCurrent("t1", new Set([null]))).resolves.toBe("superseded");
  });
});

describe("createRefreshingAuthProvider", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRetry.mockImplementation((fn: () => Promise<unknown>) => fn());
    findUnique.mockResolvedValue(row("active", "cipher:r0"));
    updateMany.mockResolvedValue({ count: 1 });
  });

  async function setup(onRefreshFailure?: jest.Mock) {
    await createRefreshingAuthProvider(
      omitUndefined<Parameters<typeof createRefreshingAuthProvider>[0]>({
        clientId: "cid",
        clientSecret: "secret",
        tokenId: "t9",
        owner: { streamerId: "s1", viewerId: null },
        logTag: "Test",
        initialRefreshToken: "r0",
        onRefreshFailure,
      })
    );
    return {
      onRefresh: mockOnRefresh.mock.calls[0][0] as (userId: string, data: unknown) => Promise<void>,
      onFailure: mockOnRefreshFailure.mock.calls[0]?.[0] as
        ((userId: string, error: Error) => void) | undefined,
    };
  }

  it("registers onRefresh that persists via the unified guarded path", async () => {
    const { onRefresh } = await setup();
    await onRefresh("u1", { accessToken: "na", refreshToken: "nr", expiresIn: 60 });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "t9", refreshToken: "cipher:r0", status: { not: "revoked" } },
        data: expect.objectContaining({ status: "active", failureCount: 0 }),
      })
    );
  });

  it("generation set follows successful persists and feeds failure marking (AAR)", async () => {
    const failure = jest.fn();
    const { onRefresh, onFailure } = await setup(failure);
    await onRefresh("u1", { accessToken: "na", refreshToken: "nr", expiresIn: 60 });
    // 工廠 wrapper 為 void，flush 微任務等落庫與集合縮回完成
    await new Promise((resolve) => setImmediate(resolve));
    findUnique.mockResolvedValue(row("active", "cipher:nr"));
    onFailure!("u1", new Error("bad refresh"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(failure).toHaveBeenCalledWith(expect.any(Error), new Set(["nr"]));
  });

  it("long-lived provider after another path refreshed: superseded, access never revoked (AAR)", async () => {
    const { onRefresh } = await setup();
    findUnique.mockResolvedValue(row("active", "cipher:r-other"));
    await onRefresh("u1", { accessToken: "na", refreshToken: "r0", expiresIn: 60 });
    expect(updateMany).not.toHaveBeenCalled();
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it("swallows persist failures (Twurple does not await the callback)", async () => {
    findUnique.mockRejectedValue(new Error("db down"));
    const { onRefresh } = await setup();
    void onRefresh("u1", { accessToken: "na" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(logger.error).toHaveBeenCalledWith(
      "Test",
      "刷新後 Token 寫入 DB 失敗",
      expect.any(Error)
    );
  });
});
