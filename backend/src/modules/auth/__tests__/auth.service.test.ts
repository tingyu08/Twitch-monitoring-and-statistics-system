import {
  handleStreamerTwitchCallback,
  warmupFollowedChannelsCache,
  reinitializeChatServiceAfterLogin,
} from "../auth.service";
import { prisma } from "../../../db/prisma";
import { logger } from "../../../utils/logger";
import { warnUnknownImageHost } from "../../../utils/image-host-warn";
import { retryDatabaseOperation } from "../../../utils/db-retry";
import { triggerFollowSyncForUser } from "../../../services/follow-sync.service";
import {
  exchangeCodeForToken,
  fetchTwitchUser,
  TWITCH_LOGIN_SCOPES,
} from "../../../utils/twitch-oauth.client";
import { signAccessToken, signRefreshToken } from "../../../utils/jwt.utils";
import { decryptToken, encryptToken } from "../../../utils/crypto.utils";
import { lockViewerEligible, lockFollowOwnerEligible } from "../../../utils/viewer-eligibility";
import { cacheManager } from "../../../utils/cache-manager";
import { revokeTwitchTokensBestEffort } from "../../../services/twitch-token-revocation";
import { probeKeepCandidateToken } from "../../../services/token-liveness";
import { twurpleChatService } from "../../../services/twitch-chat.service";
import { getFollowedChannels } from "../../../services/viewer-followed-channels.service";
import { LoginAccountStateError } from "../auth.service";

jest.mock("../../../utils/image-host-warn", () => ({ warnUnknownImageHost: jest.fn() }));
jest.mock("../../../config/env", () => ({
  env: {
    twitchRedirectUri: "https://default.example.com/callback",
  },
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    delete: jest.fn(),
    // channel upsert 成功後失效 streamer tag
    invalidateTag: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock("../../../services/twitch-token-revocation", () => ({
  revokeTwitchTokensBestEffort: jest.fn().mockResolvedValue(undefined),
}));

// 存活探測獨立 mock，避免載入 token-refresh 的 OAuth client；
// 探測本身由 token-liveness.test.ts 覆蓋。
jest.mock("../../../services/token-liveness", () => ({
  probeKeepCandidateToken: jest.fn(),
}));

jest.mock("../../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

// 用真實 retryDatabaseOperation（外層補償重試也走它），
// 只包一層 jest.fn 供斷言 options；直通 mock 會讓外層重試消失。
jest.mock("../../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn(
    jest.requireActual("../../../utils/db-retry").retryDatabaseOperation
  ),
}));

jest.mock("../../../utils/crypto.utils", () => ({
  encryptToken: jest.fn((token: string) => `enc:${token}`),
  decryptToken: jest.fn((encrypted: string) =>
    encrypted.startsWith("enc:") ? encrypted.slice(4) : encrypted
  ),
  isCiphertextKeyKnown: jest.fn(() => true),
}));

// 資格檢查直接 mock 回傳值，不 mock $queryRaw
jest.mock("../../../utils/viewer-eligibility", () => ({
  lockViewerEligible: jest.fn(),
  lockFollowOwnerEligible: jest.fn(),
}));

jest.mock("../../../utils/jwt.utils", () => ({
  signAccessToken: jest.fn(() => "signed-access"),
  signRefreshToken: jest.fn(() => "signed-refresh"),
}));

jest.mock("../../../utils/twitch-oauth.client", () => {
  const actual = jest.requireActual("../../../utils/twitch-oauth.client");
  return {
    TWITCH_LOGIN_SCOPES: actual.TWITCH_LOGIN_SCOPES,
    TWITCH_VIEWER_SCOPES: actual.TWITCH_VIEWER_SCOPES,
    parseStoredScopes: actual.parseStoredScopes,
    shouldKeepExistingToken: actual.shouldKeepExistingToken,
    exchangeCodeForToken: jest.fn(),
    fetchTwitchUser: jest.fn(),
  };
});

jest.mock("../../../services/follow-sync.service", () => ({
  triggerFollowSyncForUser: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../../services/viewer-followed-channels.service", () => ({
  getFollowedChannels: jest.fn().mockResolvedValue([]),
}));

jest.mock("../../../services/twitch-chat.service", () => ({
  twurpleChatService: {
    initialize: jest.fn().mockResolvedValue(undefined),
  },
}));

// 登入後的預熱與聊天重連以動態 import() 載入這兩個 service。npm test 帶
// --experimental-vm-modules，動態 import 走 ESM loader，只有 jest.mock 時會
// 載入真模組：聊天 service 與快取等相依在載入時就 setInterval，被假計時器
// 接管後 runAllTimersAsync 永遠跑不完。必須另外註冊成同一份 mock。
if (typeof jest.unstable_mockModule === "function") {
  jest.unstable_mockModule("../../../services/viewer-followed-channels.service", () =>
    jest.requireMock("../../../services/viewer-followed-channels.service")
  );
  jest.unstable_mockModule("../../../services/twitch-chat.service", () =>
    jest.requireMock("../../../services/twitch-chat.service")
  );
}

jest.mock("../../../db/prisma", () => {
  const mockPrisma = {
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    streamer: {
      upsert: jest.fn(),
      findUnique: jest.fn(),
    },
    viewer: {
      upsert: jest.fn(),
      update: jest.fn(),
      findUnique: jest.fn(),
    },
    channel: {
      upsert: jest.fn(),
    },
    twitchToken: {
      deleteMany: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn(),
    },
  };

  mockPrisma.$transaction.mockImplementation((arg: unknown) => {
    if (Array.isArray(arg)) {
      return Promise.all(arg);
    }

    if (typeof arg === "function") {
      return arg(mockPrisma);
    }

    return Promise.resolve(arg);
  });

  return { prisma: mockPrisma };
});

describe("auth.service", () => {
  const tokenResponse = {
    access_token: "access-token",
    refresh_token: "refresh-token",
    expires_in: 3600,
  };

  const twitchUser = {
    id: "tu-1",
    login: "channel_login",
    display_name: "Channel Display",
    profile_image_url: "https://static-cdn.jtvnw.net/avatar.png",
  };

  const streamerRecord = {
    id: "streamer-1",
    twitchUserId: "tu-1",
    displayName: "Channel Display",
    avatarUrl: "https://static-cdn.jtvnw.net/avatar.png",
  };

  const viewerRecord = {
    id: "viewer-1",
    twitchUserId: "tu-1",
    displayName: "Channel Display",
    avatarUrl: "https://static-cdn.jtvnw.net/avatar.png",
    consentedAt: new Date("2024-01-02T03:04:05.000Z"),
    consentVersion: 1,
    tokenVersion: 7,
  };

  let nodeEnvSnapshot: string | undefined;

  // 背景撤銷是 void 且 fake timers 下 setImmediate 不可用，
  // 統一 flush 足夠 microtask，避免逐一數 await 造成假綠
  const flushMicrotasks = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  beforeEach(() => {
    nodeEnvSnapshot = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2025-01-01T00:00:00.000Z"));
    jest.clearAllMocks();

    (exchangeCodeForToken as jest.Mock).mockResolvedValue(tokenResponse);
    (fetchTwitchUser as jest.Mock).mockResolvedValue(twitchUser);
    (prisma.streamer.upsert as jest.Mock).mockResolvedValue(streamerRecord);
    (prisma.viewer.upsert as jest.Mock).mockResolvedValue(viewerRecord);
    (prisma.viewer.update as jest.Mock).mockResolvedValue(viewerRecord);
    // DELETE ... RETURNING 回舊 token 列
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([
      { accessToken: "enc:old-access", refreshToken: "enc:old-refresh" },
    ]);
    // 登入失敗撤銷前查現存 token 列，預設無現存列
    (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({ id: "streamer-1" });
    (prisma.viewer.findUnique as jest.Mock).mockResolvedValue({ id: "viewer-1" });
    (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.twitchToken.create as jest.Mock).mockResolvedValue({ id: "token-1" });
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
    (lockViewerEligible as jest.Mock).mockResolvedValue(true);
    (lockFollowOwnerEligible as jest.Mock).mockResolvedValue(true);
    (probeKeepCandidateToken as jest.Mock).mockResolvedValue(null);
  });

  afterEach(() => {
    process.env.NODE_ENV = nodeEnvSnapshot;
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  describe("handleStreamerTwitchCallback", () => {
    it("returns mapped streamer and deterministic JWTs", async () => {
      const result = await handleStreamerTwitchCallback("oauth-code");

      expect(result).toEqual({
        streamer: {
          id: "streamer-1",
          twitchUserId: "tu-1",
          displayName: "Channel Display",
          avatarUrl: "https://static-cdn.jtvnw.net/avatar.png",
          channelUrl: "https://www.twitch.tv/channel_login",
        },
        accessToken: "signed-access",
        refreshToken: "signed-refresh",
      });

      // token 交換與 userinfo 共用 35 秒登入 OAuth deadline
      expect(exchangeCodeForToken).toHaveBeenCalledWith("oauth-code", {
        redirectUri: "https://default.example.com/callback",
        deadlineAt: expect.any(Number),
      });
      expect(fetchTwitchUser).toHaveBeenCalledWith("access-token", {
        deadlineAt: expect.any(Number),
      });
      // 接線：登入頭像攝入點要檢查 host 是否在前端白名單
      expect(warnUnknownImageHost).toHaveBeenCalledWith(
        "avatar",
        "https://static-cdn.jtvnw.net/avatar.png"
      );
      expect(signAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          streamerId: "streamer-1",
          viewerId: "viewer-1",
          role: "streamer",
          consentedAt: "2024-01-02T03:04:05.000Z",
          consentVersion: 1,
          tokenVersion: 7,
        })
      );
      expect(signRefreshToken).toHaveBeenCalledWith(expect.any(Object));
      // 登入不覆寫首次同意時間
      const upsertArg = (prisma.viewer.upsert as jest.Mock).mock.calls[0][0];
      expect(upsertArg.update).not.toHaveProperty("consentedAt");
      expect(prisma.viewer.update).not.toHaveBeenCalled();
    });

    // channel upsert 成功後失效 streamer tag
    it("invalidates streamer cache tag after channel upsert (LF)", async () => {
      await handleStreamerTwitchCallback("oauth-code");
      await jest.runAllTimersAsync();

      expect(cacheManager.invalidateTag).toHaveBeenCalledWith("streamer:streamer-1");
    });

    it("uses provided redirect URI", async () => {
      await handleStreamerTwitchCallback("oauth-code", "https://custom.example.com/callback");

      expect(exchangeCodeForToken).toHaveBeenCalledWith("oauth-code", {
        redirectUri: "https://custom.example.com/callback",
        deadlineAt: expect.any(Number),
      });
    });

    it("stores encrypted access and refresh tokens with computed expiry", async () => {
      await handleStreamerTwitchCallback("oauth-code");

      expect(encryptToken).toHaveBeenCalledWith("access-token");
      expect(encryptToken).toHaveBeenCalledWith("refresh-token");
      // 互動式 tx + 資格鎖（viewer 先、streamer 後）
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        maxWait: 6000,
        timeout: 15000,
      });
      expect(lockViewerEligible).toHaveBeenCalledWith(expect.anything(), "viewer-1");
      expect(lockFollowOwnerEligible).toHaveBeenCalledWith(
        expect.anything(),
        "streamer-1",
        "streamer"
      );
      expect((lockViewerEligible as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        (lockFollowOwnerEligible as jest.Mock).mock.invocationCallOrder[0]!
      );
      // 舊 token 送撤銷，清單不含新 token
      expect(revokeTwitchTokensBestEffort).toHaveBeenCalledWith([
        "enc:old-access",
        "enc:old-refresh",
      ]);
      // lookup 快取在 tx commit 後才刪（token 寫入之後）
      expect(cacheManager.delete).toHaveBeenCalledWith("lookup:viewer:tu-1");
      expect((prisma.twitchToken.create as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        (cacheManager.delete as jest.Mock).mock.invocationCallOrder[0]!
      );
      expect(prisma.twitchToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          ownerType: "streamer",
          streamerId: "streamer-1",
          viewerId: "viewer-1",
          accessToken: "enc:access-token",
          refreshToken: "enc:refresh-token",
          status: "active",
          failureCount: 0,
          expiresAt: new Date("2025-01-01T01:00:00.000Z"),
          scopes: expect.any(String),
        }),
      });
    });

    it("handles null refresh token and null expires_in", async () => {
      (exchangeCodeForToken as jest.Mock).mockResolvedValue({
        access_token: "access-token",
        refresh_token: null,
        expires_in: null,
      });

      await handleStreamerTwitchCallback("oauth-code");

      expect(encryptToken).toHaveBeenCalledTimes(1);
      expect(prisma.twitchToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          refreshToken: null,
          expiresAt: null,
        }),
      });
    });

    it("maps avatar and consent fields when DB records are nullable", async () => {
      (prisma.streamer.upsert as jest.Mock).mockResolvedValue({
        ...streamerRecord,
        avatarUrl: null,
      });
      (prisma.viewer.upsert as jest.Mock).mockResolvedValue({
        ...viewerRecord,
        consentedAt: null,
        consentVersion: null,
      });

      const result = await handleStreamerTwitchCallback("oauth-code");

      expect(result.streamer.avatarUrl).toBe("");
      // 預設 explicit：登入不補寫同意，等橫幅/自訂確認主動同意
      expect(prisma.viewer.update).not.toHaveBeenCalled();
      expect(signAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({ consentedAt: null, consentVersion: null })
      );
    });

    it("login 回滾模式才在登入補寫舊版同意", async () => {
      process.env.CONSENT_MODE = "login";
      try {
        (prisma.viewer.upsert as jest.Mock).mockResolvedValue({
          ...viewerRecord,
          consentedAt: null,
          consentVersion: null,
        });
        await handleStreamerTwitchCallback("oauth-code");
        expect(prisma.viewer.update).toHaveBeenCalledWith({
          where: { id: "viewer-1" },
          data: { consentedAt: expect.any(Date), consentVersion: 1 },
        });
      } finally {
        delete process.env.CONSENT_MODE;
      }
    });

    // 不再請求 user:read:email，也不寫入 Streamer.email；
    // 即使 Twitch 回應仍帶 email（例如舊 token 還有該 scope）也不落地。
    it("never writes email to Streamer even if Twitch returns one", async () => {
      (fetchTwitchUser as jest.Mock).mockResolvedValueOnce({
        ...twitchUser,
        email: "streamer@example.com",
      });

      await handleStreamerTwitchCallback("oauth-code");

      const upsertArg = (prisma.streamer.upsert as jest.Mock).mock.calls[0][0];
      expect(upsertArg.update).not.toHaveProperty("email");
      expect(upsertArg.create).not.toHaveProperty("email");
    });

    it("does not request user:read:email", () => {
      expect(TWITCH_LOGIN_SCOPES).not.toContain("user:read:email");
    });

    it("builds channel URL from fallback display_name then twitch-id", async () => {
      (fetchTwitchUser as jest.Mock)
        .mockResolvedValueOnce({
          ...twitchUser,
          login: undefined,
          display_name: "DisplayFallback",
        })
        .mockResolvedValueOnce({
          ...twitchUser,
          id: "tu-999",
          login: undefined,
          display_name: undefined,
        });

      const fromDisplay = await handleStreamerTwitchCallback("oauth-code-1");
      const fromId = await handleStreamerTwitchCallback("oauth-code-2");

      expect(fromDisplay.streamer.channelUrl).toBe("https://www.twitch.tv/DisplayFallback");
      expect(fromId.streamer.channelUrl).toBe("https://www.twitch.tv/twitch-tu-999");
    });

    it("propagates token exchange, user fetch, upsert and transaction failures", async () => {
      (exchangeCodeForToken as jest.Mock).mockRejectedValueOnce(new Error("oauth failed"));
      await expect(handleStreamerTwitchCallback("oauth-code")).rejects.toThrow("oauth failed");

      (exchangeCodeForToken as jest.Mock).mockResolvedValueOnce(tokenResponse);
      (fetchTwitchUser as jest.Mock).mockRejectedValueOnce(new Error("user failed"));
      await expect(handleStreamerTwitchCallback("oauth-code")).rejects.toThrow("user failed");

      (fetchTwitchUser as jest.Mock).mockResolvedValueOnce(twitchUser);
      (prisma.streamer.upsert as jest.Mock).mockRejectedValueOnce(new Error("upsert failed"));
      await expect(handleStreamerTwitchCallback("oauth-code")).rejects.toThrow("upsert failed");

      (prisma.streamer.upsert as jest.Mock).mockResolvedValueOnce(streamerRecord);
      (prisma.$transaction as jest.Mock).mockRejectedValueOnce(new Error("transaction failed"));
      await expect(handleStreamerTwitchCallback("oauth-code")).rejects.toThrow(
        "transaction failed"
      );
    });

    // 不降級保留路徑：舊列 scope 較寬、新授權只有 viewer scope。
    describe("keep existing token (no downgrade)", () => {
      const streamerScopes = [
        "user:read:follows",
        "channel:read:subscriptions",
        "channel:manage:broadcast",
        "bits:read",
      ];
      const oldRow = {
        id: "token-old",
        scopes: JSON.stringify(streamerScopes),
        accessToken: "enc:old-access",
        refreshToken: "enc:old-refresh",
      };

      beforeEach(() => {
        (exchangeCodeForToken as jest.Mock).mockResolvedValue({
          ...tokenResponse,
          scope: ["user:read:follows"],
        });
        (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([oldRow]);
      });

      it("keeps a live broader token and revokes the new login token after 60s", async () => {
        (probeKeepCandidateToken as jest.Mock).mockResolvedValue({
          tokenId: "token-old",
          refreshPlain: "old-refresh",
          verdict: "alive",
        });

        await handleStreamerTwitchCallback("oauth-code");

        expect(probeKeepCandidateToken).toHaveBeenCalledWith(
          expect.objectContaining({
            streamerId: "streamer-1",
            grantedScopes: ["user:read:follows"],
            twitchUserId: "tu-1",
            budgetMs: 10_000,
          })
        );
        // 保留舊列：不刪列、不建新列、新 token 不立即撤銷
        expect(prisma.$queryRaw).not.toHaveBeenCalled();
        expect(prisma.twitchToken.create).not.toHaveBeenCalled();
        expect(revokeTwitchTokensBestEffort).not.toHaveBeenCalled();
        // 等登入後追蹤同步用完，60 秒後才撤銷新 token
        await jest.advanceTimersByTimeAsync(60_000);
        expect(revokeTwitchTokensBestEffort).toHaveBeenCalledWith([
          "enc:access-token",
          "enc:refresh-token",
        ]);
      });

      it("does not revoke a new token whose value equals the kept token", async () => {
        (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
          { ...oldRow, refreshToken: "enc:refresh-token" },
        ]);
        (probeKeepCandidateToken as jest.Mock).mockResolvedValue({
          tokenId: "token-old",
          refreshPlain: "refresh-token",
          verdict: "alive",
        });

        await handleStreamerTwitchCallback("oauth-code");
        await jest.advanceTimersByTimeAsync(60_000);

        // 同值保護：只撤新 access，不撤與保留列同值的新 refresh
        expect(revokeTwitchTokensBestEffort).toHaveBeenCalledWith(["enc:access-token"]);
      });

      it("replaces a dead broader token with the new login token", async () => {
        (probeKeepCandidateToken as jest.Mock).mockResolvedValue({
          tokenId: "token-old",
          refreshPlain: "old-refresh",
          verdict: "dead",
        });

        await handleStreamerTwitchCallback("oauth-code");

        // 改用新 token：刪舊列、建新列、被取代者立即撤銷
        expect(prisma.$queryRaw).toHaveBeenCalled();
        expect(prisma.twitchToken.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            accessToken: "enc:access-token",
            refreshToken: "enc:refresh-token",
            scopes: JSON.stringify(["user:read:follows"]),
          }),
        });
        expect(revokeTwitchTokensBestEffort).toHaveBeenCalledWith([
          "enc:old-access",
          "enc:old-refresh",
        ]);
        // 新 token 不可被延遲撤銷
        await jest.advanceTimersByTimeAsync(60_000);
        expect(revokeTwitchTokensBestEffort).toHaveBeenCalledTimes(1);
      });

      it("still keeps the token when only the ciphertext changed since the probe", async () => {
        // 重加密只換密文、明文相同：dead 判定綁明文，照樣不保留
        (decryptToken as jest.Mock).mockImplementation((encrypted: string) =>
          encrypted.replace(/^reenc:/, "").replace(/^enc:/, "")
        );
        (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
          { ...oldRow, accessToken: "reenc:old-access", refreshToken: "reenc:old-refresh" },
        ]);
        (probeKeepCandidateToken as jest.Mock).mockResolvedValue({
          tokenId: "token-old",
          refreshPlain: "old-refresh",
          verdict: "dead",
        });
        await handleStreamerTwitchCallback("oauth-code");
        expect(prisma.twitchToken.create).toHaveBeenCalled();
      });

      it("keeps the token when the row rotated to a new generation after the probe", async () => {
        (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
          { ...oldRow, refreshToken: "enc:rotated-refresh" },
        ]);
        (probeKeepCandidateToken as jest.Mock).mockResolvedValue({
          tokenId: "token-old",
          refreshPlain: "old-refresh",
          verdict: "dead",
        });

        await handleStreamerTwitchCallback("oauth-code");

        expect(prisma.twitchToken.create).not.toHaveBeenCalled();
        expect(prisma.$queryRaw).not.toHaveBeenCalled();
      });

      it("replaces a broader token whose refresh cannot be decrypted", async () => {
        (decryptToken as jest.Mock).mockImplementationOnce(() => {
          throw new Error("Token decryption failed");
        });

        await handleStreamerTwitchCallback("oauth-code");

        expect(prisma.twitchToken.create).toHaveBeenCalled();
        expect(prisma.$queryRaw).toHaveBeenCalled();
      });

      it("keeps the broader token when the probe cannot decide", async () => {
        (probeKeepCandidateToken as jest.Mock).mockResolvedValue({
          tokenId: "token-old",
          refreshPlain: "old-refresh",
          verdict: "unknown",
        });

        await handleStreamerTwitchCallback("oauth-code");

        expect(prisma.twitchToken.create).not.toHaveBeenCalled();
      });

      it("login still succeeds and keeps the token when the probe throws", async () => {
        (probeKeepCandidateToken as jest.Mock).mockRejectedValue(new Error("probe boom"));

        const result = await handleStreamerTwitchCallback("oauth-code");

        expect(result.accessToken).toBe("signed-access");
        expect(prisma.twitchToken.create).not.toHaveBeenCalled();
      });

      it("pinned bot: dead token is replaced, undecided probe keeps it", async () => {
        process.env.TWITCH_CHAT_BOT_STREAMER_ID = "streamer-1";
        try {
          (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
            { ...oldRow, scopes: JSON.stringify([...streamerScopes, "chat:read"]) },
          ]);
          (probeKeepCandidateToken as jest.Mock).mockResolvedValue({
            tokenId: "token-old",
            refreshPlain: "old-refresh",
            verdict: "dead",
          });
          await handleStreamerTwitchCallback("oauth-code");
          expect(prisma.twitchToken.create).toHaveBeenCalled();

          jest.clearAllMocks();
          (exchangeCodeForToken as jest.Mock).mockResolvedValue({
            ...tokenResponse,
            scope: ["user:read:follows"],
          });
          (fetchTwitchUser as jest.Mock).mockResolvedValue(twitchUser);
          (prisma.streamer.upsert as jest.Mock).mockResolvedValue(streamerRecord);
          (prisma.viewer.upsert as jest.Mock).mockResolvedValue(viewerRecord);
          (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
            { ...oldRow, scopes: JSON.stringify([...streamerScopes, "chat:read"]) },
          ]);
          (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
          (lockViewerEligible as jest.Mock).mockResolvedValue(true);
          (lockFollowOwnerEligible as jest.Mock).mockResolvedValue(true);
          (probeKeepCandidateToken as jest.Mock).mockResolvedValue({
            tokenId: "token-old",
            refreshPlain: "old-refresh",
            verdict: "unknown",
          });
          await handleStreamerTwitchCallback("oauth-code");
          expect(prisma.twitchToken.create).not.toHaveBeenCalled();
        } finally {
          delete process.env.TWITCH_CHAT_BOT_STREAMER_ID;
        }
      });
    });

    it("retries channel upsert and then succeeds", async () => {
      // 第一次 $executeRaw 是登入 advisory lock，
      // 後接 refresh family 順刪/建立兩次，之後才是 channel upsert
      (prisma.$executeRaw as jest.Mock)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockRejectedValueOnce(new Error("channel upsert failed (1)"))
        .mockRejectedValueOnce(new Error("channel upsert failed (2)"))
        .mockResolvedValueOnce(1);

      await handleStreamerTwitchCallback("oauth-code");
      await jest.runAllTimersAsync();

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(6); // advisory lock + refresh family 2 次 + 3 次 channel upsert
      // 登入 upsert 必須把頻道標回 platform 並重新啟用，
      // 停用轉啟用時四個直播快取欄位以 CASE 重設（引用舊列 isMonitored）。
      // calls[0]=advisory lock、[1..2]= refresh family、[3..5]=channel upsert 三次
      const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[4][0] as {
        strings: string[];
      };
      const sqlText = sqlArg.strings.join("?");
      expect(sqlText).toContain("source = 'platform'");
      expect(sqlText).toContain('"isMonitored" = true');
      for (const field of [
        '"isLive"',
        '"currentViewerCount"',
        '"currentStreamStartedAt"',
        '"lastLiveCheckAt"',
      ]) {
        expect(sqlText).toContain(`${field} = CASE WHEN channels."isMonitored"`);
      }
      expect(logger.warn).toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith("Auth", "Channel upserted (attempt 3/5)");
      // 登入流程的 log 不得帶使用者顯示名稱
      const allLogArgs = [
        ...(logger.info as jest.Mock).mock.calls,
        ...(logger.warn as jest.Mock).mock.calls,
        ...(logger.error as jest.Mock).mock.calls,
      ].flat();
      expect(allLogArgs.some((arg) => String(arg).includes("Channel Display"))).toBe(false);
    });

    it("logs permanent error when channel upsert keeps failing", async () => {
      // 第一次是登入 advisory lock，refresh family 兩次後
      // channel upsert 全失敗
      (prisma.$executeRaw as jest.Mock)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockRejectedValue(new Error("timeout"));

      await handleStreamerTwitchCallback("oauth-code");
      await jest.runAllTimersAsync();

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(8); // advisory lock + refresh family 2 次 + 5 次 channel upsert
      expect(logger.error).toHaveBeenCalledWith(
        "Auth",
        "Channel upsert permanently failed after 5 attempts",
        expect.any(Error)
      );
    });

    // 登入與刪帳競態——資格不合格時不寫 token、登入失敗
    it("fails login without writing token when viewer was anonymized mid-login", async () => {
      (lockViewerEligible as jest.Mock).mockResolvedValue(false);

      await expect(handleStreamerTwitchCallback("oauth-code")).rejects.toBeInstanceOf(
        LoginAccountStateError
      );
      expect(prisma.twitchToken.create).not.toHaveBeenCalled();
      // 未寫入的新 token 必須背景撤銷（access+refresh 兩者）
      await flushMicrotasks();
      expect(revokeTwitchTokensBestEffort).toHaveBeenCalledWith([
        "enc:access-token",
        "enc:refresh-token",
      ]);
      expect(signAccessToken).not.toHaveBeenCalled();
      // tx 失敗不刪 lookup 快取
      expect(cacheManager.delete).not.toHaveBeenCalled();
      // 登入失敗不失效 streamer 快取
      expect(cacheManager.invalidateTag).not.toHaveBeenCalled();
    });

    // 舊 refresh 與新 token 同值時不撤銷該值，只撤舊 access
    it("does not revoke replaced token whose value equals the new token (LB)", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { accessToken: "enc:old-access", refreshToken: "enc:refresh-token" },
      ]);

      await handleStreamerTwitchCallback("oauth-code");

      expect(revokeTwitchTokensBestEffort).toHaveBeenCalledWith(["enc:old-access"]);
    });

    // 登入 tx 先取 per-streamer advisory lock 再刪舊 token
    it("takes login advisory lock before deleting replaced tokens (LC)", async () => {
      await handleStreamerTwitchCallback("oauth-code");

      // advisory lock + refresh family 順刪過期 + 建立，共 3 次
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
      const lockOrder = (prisma.$executeRaw as jest.Mock).mock.invocationCallOrder[0];
      const deleteOrder = (prisma.$queryRaw as jest.Mock).mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(deleteOrder!);
    });

    // 少了 streamerId 條件，一人登入就會刪掉並撤銷所有人的實況主憑證，不可逆
    it("deletes only the logging-in streamer's own tokens", async () => {
      await handleStreamerTwitchCallback("oauth-code");

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      const deleteSql = (prisma.$queryRaw as jest.Mock).mock.calls[0][0] as {
        text: string;
        values: unknown[];
      };
      expect(deleteSql.text).toBe(
        `DELETE FROM "twitch_tokens" WHERE "streamerId" = $1 AND "ownerType" = 'streamer' ` +
          `RETURNING "accessToken", "refreshToken"`
      );
      expect(deleteSql.values).toEqual(["streamer-1"]);
    });

    // fetchTwitchUser 失敗時 streamer 未知，只撤 access
    it("revokes only access token when fetchTwitchUser fails (LD)", async () => {
      (fetchTwitchUser as jest.Mock).mockRejectedValueOnce(new Error("twitch down"));

      await expect(handleStreamerTwitchCallback("oauth-code")).rejects.toThrow("twitch down");
      await flushMicrotasks();
      expect(revokeTwitchTokensBestEffort).toHaveBeenCalledWith(["enc:access-token"]);
    });

    // 現存列 refresh 與新 token 同值時不撤該值
    it("does not revoke failed-login refresh matching existing row (LD)", async () => {
      (lockViewerEligible as jest.Mock).mockResolvedValueOnce(false);
      (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
        { accessToken: "enc:old-access", refreshToken: "enc:refresh-token" },
      ]);

      await expect(handleStreamerTwitchCallback("oauth-code")).rejects.toThrow(
        "Account state changed"
      );
      await flushMicrotasks();
      expect(revokeTwitchTokensBestEffort).toHaveBeenCalledWith(["enc:access-token"]);
    });

    // catch 查詢失敗退回只撤 access，原錯誤照拋
    it("falls back to access-only revoke when existing-token query fails (LD)", async () => {
      (lockViewerEligible as jest.Mock).mockResolvedValueOnce(false);
      (prisma.twitchToken.findMany as jest.Mock).mockRejectedValue(new Error("db down"));

      await expect(handleStreamerTwitchCallback("oauth-code")).rejects.toThrow(
        "Account state changed"
      );
      await flushMicrotasks();
      expect(revokeTwitchTokensBestEffort).toHaveBeenCalledWith(["enc:access-token"]);
    });

    // 舊 token 解密失敗無法確認不同值，保守不撤銷
    it("does not revoke replaced token that fails to decrypt (LB)", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { accessToken: "enc:old-access", refreshToken: null },
      ]);
      (decryptToken as jest.Mock).mockImplementationOnce(() => {
        throw new Error("decrypt failed");
      });

      await handleStreamerTwitchCallback("oauth-code");

      expect(revokeTwitchTokensBestEffort).not.toHaveBeenCalled();
    });

    it("fails login without writing token when streamer was anonymized mid-login", async () => {
      (lockFollowOwnerEligible as jest.Mock).mockResolvedValue(false);

      await expect(handleStreamerTwitchCallback("oauth-code")).rejects.toMatchObject({
        code: "ACCOUNT_STATE_CHANGED",
      });
      expect(prisma.twitchToken.create).not.toHaveBeenCalled();
      // 同 viewer anonymized 路徑，未寫入的新 token 兩者都撤銷
      await flushMicrotasks();
      expect(revokeTwitchTokensBestEffort).toHaveBeenCalledWith([
        "enc:access-token",
        "enc:refresh-token",
      ]);
    });

    // 主路徑——現存列與新 token 不同值時新 access+refresh 都撤銷
    it("revokes both new tokens when existing row differs (LD main path)", async () => {
      (lockViewerEligible as jest.Mock).mockResolvedValueOnce(false);
      (prisma.twitchToken.findMany as jest.Mock).mockResolvedValue([
        { accessToken: "enc:old-access", refreshToken: "enc:old-refresh" },
      ]);

      await expect(handleStreamerTwitchCallback("oauth-code")).rejects.toThrow(
        "Account state changed"
      );
      await flushMicrotasks();
      expect(revokeTwitchTokensBestEffort).toHaveBeenCalledWith([
        "enc:access-token",
        "enc:refresh-token",
      ]);
    });

    // channel 補償晚到且 streamer 已匿名化時跳過、不重試
    it("skips channel upsert compensation when streamer no longer eligible", async () => {
      await handleStreamerTwitchCallback("oauth-code");
      // 登入本身合格；補償執行前帳號被刪除
      (lockFollowOwnerEligible as jest.Mock).mockResolvedValue(false);
      await jest.runAllTimersAsync();

      // 登入 advisory lock + refresh family 順刪/建立共 3 次，
      // channel 補償未執行（補償若執行會再多 $executeRaw）
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
      expect(logger.info).toHaveBeenCalledWith(
        "Auth",
        "Channel upsert skipped: streamer no longer eligible"
      );
      expect(logger.warn).not.toHaveBeenCalledWith("Auth", expect.stringContaining("retrying"));
    });

    // 內層短重試用預設 isTransientDbError（code 分類，
    // 不再比對 SQLite 的 database is locked／busy）；外層補償重試
    // 以 !isDataError 決定，資料錯誤只試一次不白等。
    it("uses code-based retry classifiers, not SQLite messages", async () => {
      await handleStreamerTwitchCallback("oauth-code");
      await jest.runAllTimersAsync();

      const calls = (retryDatabaseOperation as jest.Mock).mock.calls;
      expect(calls.length).toBeGreaterThanOrEqual(2);
      const outerOptions = calls[0][1] as { shouldRetry: (e: unknown) => boolean };
      const innerOptions = calls[1][1] as { shouldRetry?: unknown };
      expect(innerOptions.shouldRetry).toBeUndefined();
      // 資料錯誤（P2002）不重試；死鎖（P2010 + SQLSTATE 40P01）重試
      expect(outerOptions.shouldRetry(Object.assign(new Error("unique"), { code: "P2002" }))).toBe(
        false
      );
      expect(
        outerOptions.shouldRetry(
          Object.assign(new Error("deadlock"), { code: "P2010", meta: { code: "40P01" } })
        )
      ).toBe(true);
    });

    it("does not retry channel upsert on data errors", async () => {
      (prisma.$executeRaw as jest.Mock)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockRejectedValue(Object.assign(new Error("unique violation"), { code: "P2002" }));

      await handleStreamerTwitchCallback("oauth-code");
      await jest.runAllTimersAsync();

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(4); // advisory lock + refresh family 2 次 + 1 次 upsert
      expect(logger.error).toHaveBeenCalledWith(
        "Auth",
        "Channel upsert permanently failed after 1 attempts",
        expect.any(Error)
      );
    });

    // Keep follow-sync and chat-reinit assertions in separate tests to avoid timer-order flakiness.
    it("maps follow sync failure to logger.error in non-test mode", async () => {
      process.env.NODE_ENV = "production";
      (triggerFollowSyncForUser as jest.Mock).mockRejectedValueOnce(new Error("follow failed"));

      await handleStreamerTwitchCallback("oauth-code");
      await jest.runAllTimersAsync();
      await Promise.resolve();
      await Promise.resolve();

      expect(triggerFollowSyncForUser).toHaveBeenCalledWith("viewer-1", "access-token");
      expect(logger.error).toHaveBeenCalledWith(
        "Auth",
        "Follow sync failed after login",
        expect.any(Error)
      );
    });

    // 預設 loader 的兩個動態 import 都要接到對的函式；其他案例不是自帶
    // loader，就是沒有斷言這兩個呼叫，漏接或路徑寫錯只有這裡會紅
    it("production 登入後預熱追蹤清單並重連聊天", async () => {
      process.env.NODE_ENV = "production";
      const warmedUp = new Promise<void>((resolve) => {
        (getFollowedChannels as jest.Mock).mockImplementationOnce(async () => resolve());
      });
      const chatReinitialized = new Promise<void>((resolve) => {
        (twurpleChatService.initialize as jest.Mock).mockImplementationOnce(async () => resolve());
      });

      await handleStreamerTwitchCallback("oauth-code");
      await jest.runAllTimersAsync();
      // import 何時完成不受假計時器控制，等到真的被呼叫為止
      await Promise.all([warmedUp, chatReinitialized]);

      expect(getFollowedChannels).toHaveBeenCalledWith("viewer-1");
      expect(twurpleChatService.initialize).toHaveBeenCalled();
    });

    it("logs chat reinit failure when initialize rejects", async () => {
      const initialize = jest.fn().mockRejectedValue(new Error("chat failed"));

      reinitializeChatServiceAfterLogin(async () => ({
        twurpleChatService: {
          initialize,
        },
      }));

      await Promise.resolve();
      await Promise.resolve();

      expect(initialize).toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        "Auth",
        "Chat service reinit failed after login",
        expect.any(Error)
      );
    });

    it("logs loader-throw failures for warmup and chat reinit branches", async () => {
      warmupFollowedChannelsCache("viewer-1", () => {
        throw new Error("viewer require failed");
      });

      reinitializeChatServiceAfterLogin(() => {
        throw new Error("chat require failed");
      });

      await jest.runAllTimersAsync();

      expect(logger.error).toHaveBeenCalledWith(
        "Auth",
        "Cache warmup failed after login",
        expect.objectContaining({ message: "viewer require failed" })
      );
      expect(logger.error).toHaveBeenCalledWith(
        "Auth",
        "Chat service reinit failed after login",
        expect.objectContaining({ message: "chat require failed" })
      );
    });

    it("logs async warmup failure when getFollowedChannels rejects", async () => {
      warmupFollowedChannelsCache("viewer-1", async () => ({
        getFollowedChannels: jest.fn().mockRejectedValue(new Error("warmup failed")),
      }));

      await Promise.resolve();
      await Promise.resolve();

      expect(logger.error).toHaveBeenCalledWith(
        "Auth",
        "Cache warmup failed after login",
        expect.objectContaining({ message: "warmup failed" })
      );
    });

    it("logs loader promise rejection for warmup cache branch", async () => {
      warmupFollowedChannelsCache("viewer-1", () =>
        Promise.reject(new Error("viewer async load failed"))
      );

      await jest.runAllTimersAsync();
      await Promise.resolve();

      expect(logger.error).toHaveBeenCalledWith(
        "Auth",
        "Cache warmup failed after login",
        expect.objectContaining({ message: "viewer async load failed" })
      );
    });

    it("logs loader promise rejection for chat reinit branch", async () => {
      reinitializeChatServiceAfterLogin(() => Promise.reject(new Error("chat async load failed")));

      await jest.runAllTimersAsync();
      await Promise.resolve();

      expect(logger.error).toHaveBeenCalledWith(
        "Auth",
        "Chat service reinit failed after login",
        expect.objectContaining({ message: "chat async load failed" })
      );
    });
  });
});
