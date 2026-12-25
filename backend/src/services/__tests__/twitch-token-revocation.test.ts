/**
 * 第 6 輪審查 UZ：刷新寫回 count=0 時撤銷前濾同值，避免誤撤重新登入列
 * 沿用的 refresh token。
 */
jest.mock("../../db/prisma", () => ({
  prisma: {
    twitchToken: { findMany: jest.fn() },
    streamer: { findUnique: jest.fn() },
    viewer: { findUnique: jest.fn() },
  },
}));

jest.mock("../../utils/crypto.utils", () => ({
  decryptToken: jest.fn((t: string) => {
    if (!t.startsWith("enc:")) throw new Error("bad cipher");
    return t.slice(4);
  }),
  encryptToken: jest.fn((t: string) => `enc:${t}`),
}));

jest.mock("../../utils/logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { revokeRefreshedTokensAfterRowDeleted } from "../twitch-token-revocation";

const mockFetch = jest.fn();

function revokedTokens(): string[] {
  return mockFetch.mock.calls.map(
    (call) => (call[1].body as URLSearchParams).get("token") as string
  );
}

describe("revokeRefreshedTokensAfterRowDeleted (UZ)", () => {
  const prevClientId = process.env.TWITCH_CLIENT_ID;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.TWITCH_CLIENT_ID = "cid";
    mockFetch.mockResolvedValue({ ok: true });
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  afterAll(() => {
    process.env.TWITCH_CLIENT_ID = prevClientId;
  });

  it("revokes both tokens when no existing row holds the same values", async () => {
    (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
      { accessToken: "enc:other-access", refreshToken: "enc:other-refresh" },
    ]);

    await revokeRefreshedTokensAfterRowDeleted("new-access", "new-refresh", {
      streamerId: "s1",
      viewerId: null,
    });

    expect(revokedTokens()).toEqual(["new-access", "new-refresh"]);
  });

  it("does not revoke a refresh token still held by the re-login row", async () => {
    (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
      { accessToken: "enc:login-access", refreshToken: "enc:new-refresh" },
    ]);

    await revokeRefreshedTokensAfterRowDeleted("new-access", "new-refresh", {
      streamerId: "s1",
      viewerId: "v1",
    });

    expect(revokedTokens()).toEqual(["new-access"]);
  });

  it("revokes only the access token when the owner is unknown", async () => {
    await revokeRefreshedTokensAfterRowDeleted("new-access", "new-refresh", null);

    expect(prisma.twitchToken.findMany).not.toHaveBeenCalled();
    expect(revokedTokens()).toEqual(["new-access"]);
  });

  it("revokes only the access token when the existing-row lookup fails", async () => {
    (prisma.twitchToken.findMany as jest.Mock).mockRejectedValue(new Error("db down"));

    await revokeRefreshedTokensAfterRowDeleted("new-access", "new-refresh", {
      streamerId: "s1",
    });

    expect(revokedTokens()).toEqual(["new-access"]);
  });

  // 第 6 輪審查 XB：現存列解密失敗（無法確認與候選不同值）只撤 access。
  // 壞欄位放在第二列的 refresh 且其餘值都與候選不同：逐 token 跳過、
  // 逐列跳過、只看第一列三種改法都會多撤 refresh 而被這筆抓到。
  it("revokes only the access token when an existing row fails to decrypt", async () => {
    (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
      { accessToken: "enc:other-access", refreshToken: "enc:other-refresh" },
      { accessToken: "enc:login-access", refreshToken: "bad-cipher" },
    ]);

    await revokeRefreshedTokensAfterRowDeleted("new-access", "new-refresh", {
      streamerId: "s1",
    });

    expect(revokedTokens()).toEqual(["new-access"]);
    expect(logger.warn).toHaveBeenCalledWith(
      "TwitchTokenRevocation",
      "查現存 token 列失敗，只撤銷 access token",
      expect.any(Error)
    );
  });

  it("revokes both tokens when an existing row has a null refresh token", async () => {
    (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
      { accessToken: "enc:other-access", refreshToken: null },
    ]);

    await revokeRefreshedTokensAfterRowDeleted("new-access", "new-refresh", {
      streamerId: "s1",
    });

    expect(revokedTokens()).toEqual(["new-access", "new-refresh"]);
  });

  it("resolves the owner by twitchUserId when ids are not given", async () => {
    (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({ id: "s1" });
    (prisma.viewer.findUnique as jest.Mock).mockResolvedValue({ id: "v1" });
    (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
      { accessToken: "enc:login-access", refreshToken: "enc:new-refresh" },
    ]);

    await revokeRefreshedTokensAfterRowDeleted("new-access", "new-refresh", {
      twitchUserId: "tw-1",
    });

    expect(prisma.twitchToken.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { OR: [{ streamerId: "s1" }, { viewerId: "v1" }] },
      })
    );
    expect(revokedTokens()).toEqual(["new-access"]);
  });
});
