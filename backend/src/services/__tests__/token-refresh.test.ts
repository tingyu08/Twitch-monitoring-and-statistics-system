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
import { decryptToken } from "../../utils/crypto.utils";
import { refreshAndPersistToken, isRefreshTokenInvalidError } from "../token-refresh";
import { RefreshTokenInvalidError, TokenRevokedError } from "../../utils/errors";
import { logger } from "../../utils/logger";

const mockRefreshAccessToken = jest.fn();

describe("refreshAndPersistToken (H2)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // ACG 測試會改 decrypt 實作（reencrypt/解密失敗），每條還原預設
    (decryptToken as jest.Mock).mockImplementation((t: string) => `dec:${t}`);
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

  // ACC：同 tokenId 並行呼叫（設定 get/save、validate、recover、chat
  // 同行程撞同一顆）只打一次 Twitch refresh，共用同一結果；輪替模式
  // 下後到者不再拿舊 refresh 換 400。
  it("coalesces concurrent refreshes for the same token into one Twitch call (ACC)", async () => {
    let resolveRefresh: (value: unknown) => void = () => undefined;
    mockRefreshAccessToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );
    const first = refreshAndPersistToken("token-acc-coalesce", "enc-refresh");
    const second = refreshAndPersistToken("token-acc-coalesce", "enc-refresh");
    // 讓兩呼叫都跑到 Twitch 呼叫點
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
    resolveRefresh({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 14400 });
    await expect(first).resolves.toEqual({ accessToken: "new-access", expiresIn: 14400 });
    await expect(second).resolves.toEqual({ accessToken: "new-access", expiresIn: 14400 });
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
    // 完成後清除 in-flight：下一次呼叫重新刷新，不吃舊結果
    await refreshAndPersistToken("token-acc-coalesce", "enc-refresh");
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(2);
  });

  // ACC：並行失敗共用同一錯誤（呼叫端各自錯誤處理不變），且失敗後
  // in-flight 必須清除，否則之後永遠回放同一個失敗。
  it("shares one failure across concurrent callers and clears in-flight (ACC)", async () => {
    const failure = new RefreshTokenInvalidError();
    let rejectRefresh: (reason: unknown) => void = () => undefined;
    mockRefreshAccessToken.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRefresh = reject;
        })
    );
    const first = refreshAndPersistToken("token-acc-failure", "enc-refresh");
    const second = refreshAndPersistToken("token-acc-failure", "enc-refresh");
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
    rejectRefresh(failure);
    await expect(first).rejects.toBe(failure);
    await expect(second).rejects.toBe(failure);
    // 清除後可重試並成功
    await expect(refreshAndPersistToken("token-acc-failure", "enc-refresh")).resolves.toEqual({
      accessToken: "new-access",
      expiresIn: 14400,
    });
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(2);
  });

  // ACC：不同 tokenId 不合併，各自刷新。
  it("does not coalesce refreshes for different tokens (ACC)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock).mockImplementation(
      async ({ where }: { where: { id: string } }) => ({
        streamerId: "s1",
        viewerId: "v1",
        status: "active",
        refreshToken: `enc-${where.id}`,
      })
    );
    await Promise.all([
      refreshAndPersistToken("token-1", "enc-token-1"),
      refreshAndPersistToken("token-2", "enc-token-2"),
    ]);
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(2);
  });

  // ACC：同 tokenId 不同參數密文（不同世代）不合併——舊世代
  // invalid 不可傳播給帶新世代的呼叫端，否則它以新世代 known
  // 集合誤標從未被試過的新 pair。key 只用 tokenId 時此條紅。
  it("does not coalesce different refresh generations for the same token (ACC)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock)
      .mockResolvedValueOnce({
        streamerId: "s1",
        viewerId: "v1",
        status: "active",
        refreshToken: "enc-old",
      })
      .mockResolvedValueOnce({
        streamerId: "s1",
        viewerId: "v1",
        status: "active",
        refreshToken: "enc-new",
      });
    mockRefreshAccessToken.mockImplementation(async (plain: string) => {
      if (plain === "dec:enc-old") {
        throw new RefreshTokenInvalidError();
      }
      return { access_token: "new-access", refresh_token: "new-refresh", expires_in: 14400 };
    });
    const stale = refreshAndPersistToken("token-acc-generation", "enc-old");
    const fresh = refreshAndPersistToken("token-acc-generation", "enc-new");
    await expect(stale).rejects.toBeInstanceOf(RefreshTokenInvalidError);
    await expect(fresh).resolves.toEqual({ accessToken: "new-access", expiresIn: 14400 });
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(2);
  });

  // ACC：leader 還在查列時加入，查列與 Twitch 各只一次。
  it("coalesces a caller joining during the owner lookup (ACC)", async () => {
    let resolveLookup: (value: unknown) => void = () => undefined;
    (prisma.twitchToken.findUnique as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLookup = resolve;
        })
    );
    const first = refreshAndPersistToken("token-acc-lookup", "enc-refresh");
    const second = refreshAndPersistToken("token-acc-lookup", "enc-refresh");
    await new Promise((resolve) => setImmediate(resolve));
    expect(prisma.twitchToken.findUnique).toHaveBeenCalledTimes(1);
    resolveLookup({
      streamerId: "s1",
      viewerId: "v1",
      status: "active",
      refreshToken: "enc-refresh",
    });
    await expect(first).resolves.toEqual({ accessToken: "new-access", expiresIn: 14400 });
    await expect(second).resolves.toEqual({ accessToken: "new-access", expiresIn: 14400 });
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
  });

  // ACC：leader 在 persist 時加入（Twitch 已輪替、列上仍舊值，
  // 合併最有價值的時段），Twitch 仍只一次。
  it("coalesces a caller joining during persist (ACC)", async () => {
    let resolveUpdate: (value: unknown) => void = () => undefined;
    (prisma.twitchToken.updateMany as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        })
    );
    const first = refreshAndPersistToken("token-acc-persist", "enc-refresh");
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
    const second = refreshAndPersistToken("token-acc-persist", "enc-refresh");
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
    resolveUpdate({ count: 1 });
    await expect(first).resolves.toEqual({ accessToken: "new-access", expiresIn: 14400 });
    await expect(second).resolves.toEqual({ accessToken: "new-access", expiresIn: 14400 });
  });

  // ACC：共享 REVOKED 預檢結果，查列只一次、不打 Twitch。
  it("shares the revoked pre-check across concurrent callers (ACC)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      streamerId: "s1",
      viewerId: "v1",
      status: "revoked",
      refreshToken: "enc-refresh",
    });
    const first = refreshAndPersistToken("token-acc-revoked", "enc-refresh");
    const second = refreshAndPersistToken("token-acc-revoked", "enc-refresh");
    await expect(first).rejects.toBeInstanceOf(TokenRevokedError);
    await expect(second).rejects.toBeInstanceOf(TokenRevokedError);
    expect(prisma.twitchToken.findUnique).toHaveBeenCalledTimes(1);
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
  });

  // ACC：flight 120 秒上限——底層卡死（persist/撤銷 DB 單句
  // statement_timeout 預設 60 秒仍大於 flight 餘裕，見
  // token-refresh 檔頭）不可吸住所有後來同 key 呼叫；到期全員
  // TimeoutError、entry 清除，下一次呼叫可成功。
  it("caps a stuck flight at 120s and clears it for the next caller (ACC)", async () => {
    jest.useFakeTimers();
    try {
      mockRefreshAccessToken.mockImplementationOnce(() => new Promise(() => undefined));
      let settled = 0;
      const first = refreshAndPersistToken("token-acc-stuck", "enc-refresh");
      const second = refreshAndPersistToken("token-acc-stuck", "enc-refresh");
      void first.then(
        () => {
          settled += 1;
        },
        () => {
          settled += 1;
        }
      );
      void second.then(
        () => {
          settled += 1;
        },
        () => {
          settled += 1;
        }
      );
      const firstAssertion = expect(first).rejects.toMatchObject({
        name: "TimeoutError",
        message: "refreshAndPersistToken flight timed out",
        timeoutMs: 120_000,
      });
      const secondAssertion = expect(second).rejects.toMatchObject({ name: "TimeoutError" });
      await jest.advanceTimersByTimeAsync(119_999);
      expect(settled).toBe(0);
      await jest.advanceTimersByTimeAsync(1);
      await firstAssertion;
      await secondAssertion;
      expect(settled).toBe(2);
      // entry 已清除：下一次呼叫重新刷新並成功（被放棄的舊 run
      // 晚到不影響新 flight，本 mock 永不返回模擬卡死）
      await expect(refreshAndPersistToken("token-acc-stuck", "enc-refresh")).resolves.toEqual({
        accessToken: "new-access",
        expiresIn: 14400,
      });
      expect(mockRefreshAccessToken).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  // ACG 項2＋項1：參數舊世代、列上已換新 pair 且 access 新鮮時
  // 直接回列上 access，不再打 Twitch 輪替一次（遲到舊密文呼叫）；
  // 不寫 DB，log 不含 token 明文。
  it("returns the row's fresh access without refreshing when the caller generation is stale (ACG)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      streamerId: "s1",
      viewerId: "v1",
      status: "active",
      refreshToken: "enc-newer",
      accessToken: "enc-row-access",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const result = await refreshAndPersistToken("token-1", "enc-refresh");
    expect(result.accessToken).toBe("dec:enc-row-access");
    expect(result.expiresIn).toBeGreaterThan(3500);
    expect(result.expiresIn).toBeLessThanOrEqual(3600);
    expect(mockRefreshAccessToken).not.toHaveBeenCalled();
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
    expect(JSON.stringify((logger.info as jest.Mock).mock.calls)).not.toContain("dec:");
  });

  // ACG：預檢邊界——剩 59 秒不命中照刷列上值，剩 61 秒命中。
  it.each([
    [59_000, false],
    [61_000, true],
  ])("pre-check freshness boundary at %ims remaining (ACG)", async (remainingMs, hit) => {
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      streamerId: "s1",
      viewerId: "v1",
      status: "active",
      refreshToken: "enc-newer",
      accessToken: "enc-row-access",
      expiresAt: new Date(Date.now() + remainingMs),
    });
    const result = await refreshAndPersistToken("token-1", "enc-refresh");
    if (hit) {
      expect(result.accessToken).toBe("dec:enc-row-access");
      expect(mockRefreshAccessToken).not.toHaveBeenCalled();
    } else {
      expect(result.accessToken).toBe("new-access");
      expect(mockRefreshAccessToken).toHaveBeenCalledWith("dec:enc-newer");
    }
  });

  // ACG：expiresAt null（到期未知）不預檢，照刷列上值。
  it("still refreshes when the row access expiry is unknown (ACG)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      streamerId: "s1",
      viewerId: "v1",
      status: "active",
      refreshToken: "enc-newer",
      accessToken: "enc-row-access",
      expiresAt: null,
    });
    const result = await refreshAndPersistToken("token-1", "enc-refresh");
    expect(result.accessToken).toBe("new-access");
    expect(mockRefreshAccessToken).toHaveBeenCalledWith("dec:enc-newer");
  });

  // ACG：列非 ACTIVE（recover 的 INVALID 需 persist 翻回 ACTIVE）
  // 不預檢，即使 access 新鮮也照刷。
  it("still refreshes a non-active row so persist can reactivate it (ACG)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      streamerId: "s1",
      viewerId: "v1",
      status: "invalid",
      refreshToken: "enc-newer",
      accessToken: "enc-row-access",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const result = await refreshAndPersistToken("token-1", "enc-refresh");
    expect(result.accessToken).toBe("new-access");
    expect(mockRefreshAccessToken).toHaveBeenCalledWith("dec:enc-newer");
  });

  // ACG：同世代（參數密文＝列上密文）access 正是被 401 的那顆，
  // 即使未過期也照刷，不可直接回列上 access。
  it("still refreshes the same generation even when the row access is fresh (ACG)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      streamerId: "s1",
      viewerId: "v1",
      status: "active",
      refreshToken: "enc-refresh",
      accessToken: "enc-row-access",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const result = await refreshAndPersistToken("token-1", "enc-refresh");
    expect(result.accessToken).toBe("new-access");
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(1);
  });

  // ACG：reencrypt 只換密文明文相同＝同世代，照刷（世代認明文、
  // 不認密文；誤用密文比對時此條紅）。
  it("still refreshes after re-encryption when the plaintext generation is unchanged (ACG)", async () => {
    (decryptToken as jest.Mock).mockImplementation((t: string) =>
      t === "enc-refresh" || t === "enc-reencrypted" ? "plain-R" : `dec:${t}`
    );
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      streamerId: "s1",
      viewerId: "v1",
      status: "active",
      refreshToken: "enc-reencrypted",
      accessToken: "enc-row-access",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const result = await refreshAndPersistToken("token-1", "enc-refresh");
    expect(result.accessToken).toBe("new-access");
    expect(mockRefreshAccessToken).toHaveBeenCalledWith("plain-R");
  });

  // ACG：參數或列上 access 解密失敗不拋錯、不預檢，照刷列上值
  // （維持 AAR 行為：參數本來就不解密，壞 access 由 persist 覆寫）。
  it.each([["enc-refresh"], ["enc-row-access"]])(
    "falls through to refresh when %s cannot be decrypted (ACG)",
    async (badCipher) => {
      (decryptToken as jest.Mock).mockImplementation((t: string) => {
        if (t === badCipher) throw new Error("decrypt failed");
        return `dec:${t}`;
      });
      (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
        streamerId: "s1",
        viewerId: "v1",
        status: "active",
        refreshToken: "enc-newer",
        accessToken: "enc-row-access",
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const result = await refreshAndPersistToken("token-1", "enc-refresh");
      expect(result.accessToken).toBe("new-access");
      expect(mockRefreshAccessToken).toHaveBeenCalledWith("dec:enc-newer");
    }
  );

  // ACG 項1：送出的 refresh 收 invalid、重讀發現列上世代已換新
  // 且 access 新鮮（贏家已 persist，或 Twurple 路徑換的），回列上
  // access，不誤回 reauth。
  it("recovers from invalid when the row generation moved during refresh (ACG)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock)
      .mockResolvedValueOnce({
        streamerId: "s1",
        viewerId: "v1",
        status: "active",
        refreshToken: "enc-refresh",
        accessToken: "enc-old-access",
        expiresAt: new Date(Date.now() - 1000),
      })
      .mockResolvedValue({
        status: "active",
        refreshToken: "enc-newer",
        accessToken: "enc-row-access",
        expiresAt: new Date(Date.now() + 3600_000),
      });
    mockRefreshAccessToken.mockRejectedValueOnce(new RefreshTokenInvalidError());
    const result = await refreshAndPersistToken("token-1", "enc-refresh");
    expect(result.accessToken).toBe("dec:enc-row-access");
    expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
    expect(JSON.stringify((logger.info as jest.Mock).mock.calls)).not.toContain("dec:");
  });

  // ACG：invalid 且重讀世代未變（真的死了）原樣拋 invalid。
  it("rethrows invalid when the row generation is unchanged on re-read (ACG)", async () => {
    const failure = new RefreshTokenInvalidError();
    mockRefreshAccessToken.mockRejectedValueOnce(failure);
    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toBe(failure);
    expect(prisma.twitchToken.findUnique).toHaveBeenCalledTimes(2);
  });

  // ACG：invalid 期間列被手動 REVOKED，重讀改拋 TokenRevokedError
  // （recover 計 skipped 而非 stillInvalid，比照 AAR persist 路徑）。
  it("throws TokenRevokedError when revoked during a failed refresh (ACG)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock)
      .mockResolvedValueOnce({
        streamerId: "s1",
        viewerId: "v1",
        status: "active",
        refreshToken: "enc-refresh",
      })
      .mockResolvedValue({ status: "revoked", refreshToken: "enc-refresh" });
    mockRefreshAccessToken.mockRejectedValueOnce(new RefreshTokenInvalidError());
    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toBeInstanceOf(
      TokenRevokedError
    );
  });

  // ACG：invalid 重讀時列已消失，回原 invalid（呼叫端 mark 走
  // missing outcome，不在此另造語意）。
  it("rethrows invalid when the row disappeared on re-read (ACG)", async () => {
    (prisma.twitchToken.findUnique as jest.Mock)
      .mockResolvedValueOnce({
        streamerId: "s1",
        viewerId: "v1",
        status: "active",
        refreshToken: "enc-refresh",
      })
      .mockResolvedValue(null);
    const failure = new RefreshTokenInvalidError();
    mockRefreshAccessToken.mockRejectedValueOnce(failure);
    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toBe(failure);
  });

  // ACG（Claude 辯論必改）：重讀 DB 失敗往外拋該錯誤、不吞成原
  // invalid——recover 不標記，吞掉會掩蓋 DB 故障繼續整批。
  it("propagates re-read DB failures instead of masking them as invalid (ACG)", async () => {
    const dbFailure = Object.assign(new Error("lock"), { code: "55P03" });
    (prisma.twitchToken.findUnique as jest.Mock)
      .mockResolvedValueOnce({
        streamerId: "s1",
        viewerId: "v1",
        status: "active",
        refreshToken: "enc-refresh",
      })
      .mockRejectedValueOnce(dbFailure);
    mockRefreshAccessToken.mockRejectedValueOnce(new RefreshTokenInvalidError());
    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toBe(dbFailure);
  });

  // ACG：重讀包 LONG 逾時，TimeoutError 往外拋（validate/recover
  // 中止整批，比照 AAO），不吞成 invalid。
  it("times out the invalid re-read at LONG and propagates TimeoutError (ACG)", async () => {
    jest.useFakeTimers();
    try {
      (prisma.twitchToken.findUnique as jest.Mock)
        .mockResolvedValueOnce({
          streamerId: "s1",
          viewerId: "v1",
          status: "active",
          refreshToken: "enc-refresh",
        })
        .mockImplementationOnce(() => new Promise(() => undefined));
      mockRefreshAccessToken.mockRejectedValueOnce(new RefreshTokenInvalidError());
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
        timeoutMs: 30_000,
      });
      await jest.advanceTimersByTimeAsync(29_999);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });

  // ACG：一般暫時失敗不觸發重讀（catch 範圍只限 invalid）。
  it("does not re-read the row on transient refresh failures (ACG)", async () => {
    mockRefreshAccessToken.mockRejectedValueOnce(new Error("Failed to refresh access token"));
    await expect(refreshAndPersistToken("token-1", "enc-refresh")).rejects.toThrow(
      "Failed to refresh access token"
    );
    expect(prisma.twitchToken.findUnique).toHaveBeenCalledTimes(1);
  });

  // ACG 項1 人工情境：不同 key 兩 flight 預檢時 access 已過期、
  // 都送列上同一支 R1，贏家先 persist、輸家收 invalid 後重讀
  // 換世代回列上 access，不誤回 reauth。
  it("lets the loser of two different-key flights recover after the winner persists (ACG)", async () => {
    const expiredRow = {
      streamerId: "s1",
      viewerId: "v1",
      status: "active",
      refreshToken: "enc-r1",
      accessToken: "enc-old-access",
      expiresAt: new Date(Date.now() - 1000),
    };
    (prisma.twitchToken.findUnique as jest.Mock)
      .mockResolvedValueOnce(expiredRow) // 輸家查列
      .mockResolvedValueOnce(expiredRow) // 贏家查列
      .mockResolvedValueOnce({ status: "active", refreshToken: "enc-r1" }) // 贏家 persist CAS
      .mockResolvedValue({
        // 輸家 invalid 重讀：贏家已落庫新 pair
        status: "active",
        refreshToken: "enc-r2",
        accessToken: "enc-row-access",
        expiresAt: new Date(Date.now() + 3600_000),
      });
    let resolveWinner: (value: unknown) => void = () => undefined;
    let rejectLoser: (reason: unknown) => void = () => undefined;
    mockRefreshAccessToken
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectLoser = reject;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveWinner = resolve;
          })
      );
    const loser = refreshAndPersistToken("token-acg-race", "enc-old-param");
    await new Promise((resolve) => setImmediate(resolve));
    const winner = refreshAndPersistToken("token-acg-race", "enc-r1");
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockRefreshAccessToken).toHaveBeenCalledTimes(2);
    expect(mockRefreshAccessToken).toHaveBeenNthCalledWith(1, "dec:enc-r1");
    expect(mockRefreshAccessToken).toHaveBeenNthCalledWith(2, "dec:enc-r1");
    resolveWinner({ access_token: "winner-access", refresh_token: "r2", expires_in: 14400 });
    await expect(winner).resolves.toEqual({ accessToken: "winner-access", expiresIn: 14400 });
    rejectLoser(new RefreshTokenInvalidError());
    await expect(loser).resolves.toMatchObject({ accessToken: "dec:enc-row-access" });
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
