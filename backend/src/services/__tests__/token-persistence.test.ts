/**
 * WI（QUA-4）：token 刷新落庫統一欄位 + auth provider 工廠。
 * 四條路徑（token-refresh/chat/helix/revenue）最終都進 persistRefreshedToken，
 * 這裡鎖住欄位集合、count=0 順序（onRowDeleted 先於撤銷）與工廠錯誤吞噬。
 */

jest.mock("../../db/prisma", () => ({
  prisma: { twitchToken: { updateMany: jest.fn() } },
}));
jest.mock("../../utils/crypto.utils", () => ({
  encryptToken: jest.fn((t: string) => `enc:${t}`),
}));
jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn: () => unknown) => fn()),
}));
const mockRevoke = jest.fn().mockResolvedValue(undefined);
jest.mock("../twitch-token-revocation", () => ({
  revokeRefreshedTokensAfterRowDeleted: (...args: unknown[]) => mockRevoke(...args),
}));
jest.mock("../../utils/logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
const mockOnRefresh = jest.fn();
jest.mock("../../utils/esm-import", () => ({
  importTwurpleAuth: jest.fn(async () => ({
    RefreshingAuthProvider: jest.fn().mockImplementation(() => ({
      onRefresh: mockOnRefresh,
      onRefreshFailure: jest.fn(),
      addUserForToken: jest.fn(),
    })),
  })),
}));

import { prisma } from "../../db/prisma";
import { retryDatabaseOperation } from "../../utils/db-retry";
import { logger } from "../../utils/logger";
import { persistRefreshedToken } from "../token-persistence";
import { createRefreshingAuthProvider } from "../twitch-auth-provider";

const updateMany = prisma.twitchToken.updateMany as jest.Mock;

describe("persistRefreshedToken (WI/QUA-4)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    updateMany.mockResolvedValue({ count: 1 });
  });

  it("writes the unified field set", async () => {
    const count = await persistRefreshedToken(
      "t1",
      { accessToken: "a", refreshToken: "r", expiresIn: 3600 },
      { streamerId: "s1", viewerId: null }
    );
    expect(count).toBe(1);
    expect(retryDatabaseOperation).toHaveBeenCalled();
    const data = updateMany.mock.calls[0][0].data;
    expect(Object.keys(data).sort()).toEqual(
      [
        "accessToken",
        "expiresAt",
        "failureCount",
        "lastValidatedAt",
        "refreshToken",
        "status",
      ].sort()
    );
    expect(data).toMatchObject({
      accessToken: "enc:a",
      refreshToken: "enc:r",
      status: "active",
      failureCount: 0,
    });
    expect(data.expiresAt.getTime()).toBeGreaterThan(Date.now() + 3500 * 1000);
    expect(data.lastValidatedAt).toEqual(expect.any(Date));
    expect(mockRevoke).not.toHaveBeenCalled();
  });

  it("missing refreshToken does not overwrite, missing expiresIn nulls expiresAt", async () => {
    await persistRefreshedToken("t1", { accessToken: "a" }, null);
    const data = updateMany.mock.calls[0][0].data;
    expect(data.refreshToken).toBeUndefined();
    expect(data.expiresAt).toBeNull();
  });

  it("count=0 runs onRowDeleted before revoking", async () => {
    updateMany.mockResolvedValue({ count: 0 });
    const order: string[] = [];
    mockRevoke.mockImplementation(async () => {
      order.push("revoke");
    });
    const count = await persistRefreshedToken(
      "t1",
      { accessToken: "a", refreshToken: "r", expiresIn: 10 },
      { twitchUserId: "u1" },
      () => order.push("onRowDeleted")
    );
    expect(count).toBe(0);
    expect(order).toEqual(["onRowDeleted", "revoke"]);
    expect(mockRevoke).toHaveBeenCalledWith("a", "r", { twitchUserId: "u1" });
  });
});

describe("createRefreshingAuthProvider (WI/QUA-4)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    updateMany.mockResolvedValue({ count: 1 });
  });

  it("registers onRefresh that persists via the unified path", async () => {
    await createRefreshingAuthProvider({
      clientId: "cid",
      clientSecret: "secret",
      tokenId: "t9",
      owner: { streamerId: "s1", viewerId: null },
      logTag: "Test",
    });
    expect(mockOnRefresh).toHaveBeenCalledTimes(1);
    const cb = mockOnRefresh.mock.calls[0][0] as (userId: string, data: unknown) => Promise<void>;
    await cb("u1", { accessToken: "na", refreshToken: "nr", expiresIn: 60 });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "t9" },
        data: expect.objectContaining({ status: "active", failureCount: 0 }),
      })
    );
  });

  it("swallows persist failures (Twurple does not await the callback)", async () => {
    updateMany.mockRejectedValue(new Error("db down"));
    await createRefreshingAuthProvider({
      clientId: "cid",
      clientSecret: "secret",
      tokenId: "t9",
      owner: null,
      logTag: "Test",
    });
    const cb = mockOnRefresh.mock.calls[0][0] as (userId: string, data: unknown) => Promise<void>;
    // XJ：工廠 onRefresh 回調為 void wrapper，呼叫後等微任務完成
    void cb("u1", { accessToken: "na" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(logger.error).toHaveBeenCalledWith(
      "Test",
      "刷新後 Token 寫入 DB 失敗",
      expect.any(Error)
    );
  });
});
