/**
 * ZS：登出交易自 auth.routes logoutHandler 移入 logout.service 後的直接鎖定。
 * tx 用與全域 prisma 不同的 mock 物件——tx 內誤用全域 prisma 時
 * routes 測試（同一物件當 tx）抓不到，這裡抓得到。
 * deleteRefreshTokenFamilies 不 mock，走真實函式以 $executeRaw 斷言。
 */

type SqlLike = { text: string; values: unknown[] };

describe("logout.service runLogoutTransaction (ZS)", () => {
  let service: typeof import("../logout.service");
  let txMock: {
    viewer: { updateMany: jest.Mock; findUnique: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
  };
  let prismaMock: {
    viewer: { updateMany: jest.Mock; findUnique: jest.Mock };
    $queryRaw: jest.Mock;
    $executeRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  beforeEach(() => {
    jest.resetModules();

    txMock = {
      viewer: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ twitchUserId: "tw-updated" }),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $executeRaw: jest.fn().mockResolvedValue(1),
    };
    prismaMock = {
      viewer: { updateMany: jest.fn(), findUnique: jest.fn() },
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn(),
      $transaction: jest.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
        callback(txMock)
      ),
    };

    jest.doMock("../../../db/prisma", () => ({ prisma: prismaMock }));
    jest.doMock("../../../utils/logger", () => ({
      logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    }));

    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      service = require("../logout.service") as typeof import("../logout.service");
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  const expectGlobalPrismaUnused = () => {
    expect(prismaMock.viewer.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.viewer.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
  };

  it("viewer+streamer：鎖順序 updateMany→findUnique→刪 family→刪 token，SQL 為 OR 兩欄", async () => {
    txMock.$queryRaw.mockResolvedValueOnce([
      { accessToken: "enc-1", refreshToken: "enc-r1" },
      { accessToken: "enc-2", refreshToken: null },
    ]);

    const result = await service.runLogoutTransaction({
      viewerId: "viewer-1",
      streamerId: "streamer-1",
      tokenVersion: 3,
    });

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function));
    expect(txMock.viewer.updateMany).toHaveBeenCalledWith({
      where: { id: "viewer-1", tokenVersion: 3 },
      data: { tokenVersion: { increment: 1 } },
    });
    expect(txMock.viewer.findUnique).toHaveBeenCalledWith({
      where: { id: "viewer-1" },
      select: { twitchUserId: true },
    });
    // deleteRefreshTokenFamilies 用 tagged template：第一參數是 strings 陣列
    const familyCall = txMock.$executeRaw.mock.calls[0] as [string[], string];
    expect(familyCall[0].join("?")).toContain('DELETE FROM "refresh_token_families"');
    expect(familyCall[0].join("?")).toContain('"viewerId" = ?');
    expect(familyCall[1]).toBe("viewer-1");
    const tokenSql = txMock.$queryRaw.mock.calls[0][0] as SqlLike;
    expect(tokenSql.text).toBe(
      'DELETE FROM "twitch_tokens" WHERE "viewerId" = $1 OR "streamerId" = $2 ' +
        'RETURNING "accessToken", "refreshToken"'
    );
    expect(tokenSql.values).toEqual(["viewer-1", "streamer-1"]);

    const order = (mock: jest.Mock) => mock.mock.invocationCallOrder[0];
    expect(order(txMock.viewer.updateMany)).toBeLessThan(order(txMock.viewer.findUnique));
    expect(order(txMock.viewer.findUnique)).toBeLessThan(order(txMock.$executeRaw));
    expect(order(txMock.$executeRaw)).toBeLessThan(order(txMock.$queryRaw));

    // refreshToken 為 null 的列只收 accessToken
    expect(result).toEqual({
      encryptedTokens: ["enc-1", "enc-r1", "enc-2"],
      updatedTwitchUserId: "tw-updated",
    });
    expectGlobalPrismaUnused();
  });

  it("viewer-only：SQL 只刪 viewerId 欄", async () => {
    const result = await service.runLogoutTransaction({
      viewerId: "viewer-2",
      streamerId: undefined,
      tokenVersion: 1,
    });

    const tokenSql = txMock.$queryRaw.mock.calls[0][0] as SqlLike;
    expect(tokenSql.text).toBe(
      'DELETE FROM "twitch_tokens" WHERE "viewerId" = $1 ' +
        'RETURNING "accessToken", "refreshToken"'
    );
    expect(tokenSql.values).toEqual(["viewer-2"]);
    expect(result.updatedTwitchUserId).toBe("tw-updated");
    expectGlobalPrismaUnused();
  });

  it("streamer-only：不 bump、不刪 family，SQL 只刪 streamerId 欄", async () => {
    txMock.$queryRaw.mockResolvedValueOnce([{ accessToken: "enc-s", refreshToken: "enc-sr" }]);

    const result = await service.runLogoutTransaction({
      viewerId: undefined,
      streamerId: "streamer-9",
      tokenVersion: undefined,
    });

    expect(txMock.viewer.updateMany).not.toHaveBeenCalled();
    expect(txMock.viewer.findUnique).not.toHaveBeenCalled();
    expect(txMock.$executeRaw).not.toHaveBeenCalled();
    const tokenSql = txMock.$queryRaw.mock.calls[0][0] as SqlLike;
    expect(tokenSql.text).toBe(
      'DELETE FROM "twitch_tokens" WHERE "streamerId" = $1 ' +
        'RETURNING "accessToken", "refreshToken"'
    );
    expect(tokenSql.values).toEqual(["streamer-9"]);
    expect(result).toEqual({
      encryptedTokens: ["enc-s", "enc-sr"],
      updatedTwitchUserId: null,
    });
    expectGlobalPrismaUnused();
  });

  it("count=0（已撤銷/已重新登入）：不查 twitchUserId、不刪 family/token，回空結果", async () => {
    txMock.viewer.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await service.runLogoutTransaction({
      viewerId: "viewer-3",
      streamerId: "streamer-3",
      tokenVersion: 3,
    });

    expect(txMock.viewer.findUnique).not.toHaveBeenCalled();
    expect(txMock.$executeRaw).not.toHaveBeenCalled();
    expect(txMock.$queryRaw).not.toHaveBeenCalled();
    expect(result).toEqual({ encryptedTokens: [], updatedTwitchUserId: null });
  });

  it("缺 tokenVersion：tx 仍開一次、tx 內零操作（含 streamer token 不刪）", async () => {
    const result = await service.runLogoutTransaction({
      viewerId: "viewer-4",
      streamerId: "streamer-4",
      tokenVersion: undefined,
    });

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(txMock.viewer.updateMany).not.toHaveBeenCalled();
    expect(txMock.viewer.findUnique).not.toHaveBeenCalled();
    expect(txMock.$executeRaw).not.toHaveBeenCalled();
    expect(txMock.$queryRaw).not.toHaveBeenCalled();
    expect(result).toEqual({ encryptedTokens: [], updatedTwitchUserId: null });
  });

  it("兩 ID 皆無：tx 仍開、零操作、回空結果（呼叫端仍回 200 清 cookie）", async () => {
    const result = await service.runLogoutTransaction({
      viewerId: undefined,
      streamerId: undefined,
      tokenVersion: undefined,
    });

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(txMock.viewer.updateMany).not.toHaveBeenCalled();
    expect(txMock.$queryRaw).not.toHaveBeenCalled();
    expect(result).toEqual({ encryptedTokens: [], updatedTwitchUserId: null });
  });

  it("viewer 列查無 twitchUserId：updatedTwitchUserId 回 null、token 照刪", async () => {
    txMock.viewer.findUnique.mockResolvedValueOnce(null);

    const result = await service.runLogoutTransaction({
      viewerId: "viewer-5",
      streamerId: undefined,
      tokenVersion: 2,
    });

    expect(txMock.$executeRaw).toHaveBeenCalledTimes(1);
    expect(txMock.$queryRaw).toHaveBeenCalledTimes(1);
    expect(result.updatedTwitchUserId).toBeNull();
  });

  it("tx 失敗原樣 throw（不包裝、不吞錯）", async () => {
    const dbError = new Error("db down");
    prismaMock.$transaction.mockRejectedValueOnce(dbError);

    await expect(
      service.runLogoutTransaction({
        viewerId: "viewer-6",
        streamerId: undefined,
        tokenVersion: 1,
      })
    ).rejects.toBe(dbError);
  });
});
