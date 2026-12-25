import { twurpleHelixService } from "../twitch-helix.service";
import * as esmImportUtils from "../../utils/esm-import";
import { logger } from "../../utils/logger";
import { warnUnknownImageHost } from "../../utils/image-host-warn";
import { prisma } from "../../db/prisma";
import { encryptToken } from "../../utils/crypto.utils";
import { revokeRefreshedTokensAfterRowDeleted } from "../twitch-token-revocation";

const mockUsersApi = {
  getUserByName: jest.fn(),
  getUserById: jest.fn(),
  getUsersByIds: jest.fn(),
};

const mockChannelsApi = {
  getChannelInfoById: jest.fn(),
  getChannelFollowerCount: jest.fn(),
  getFollowedChannelsPaginated: jest.fn(),
};

const mockStreamsApi = {
  getStreamByUserId: jest.fn(),
  getStreamsByUserIds: jest.fn(),
};

const mockHelixApiClientInstance = {
  users: mockUsersApi,
  channels: mockChannelsApi,
  streams: mockStreamsApi,
};

jest.mock("../../utils/image-host-warn", () => ({ warnUnknownImageHost: jest.fn() }));
jest.mock("../../utils/esm-import", () => ({
  importTwurpleApi: jest.fn(),
  importTwurpleAuth: jest.fn(),
}));

jest.mock("../../utils/logger", () => ({
  twurpleLoggerOptions: () => ({ minLevel: "error" }),
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    twitchToken: {
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest
        .fn()
        .mockResolvedValue({ status: "active", refreshToken: "cipher:refresh-token" }),
    },
  },
}));

jest.mock("../twitch-token-revocation", () => ({
  revokeRefreshedTokensAfterRowDeleted: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../utils/crypto.utils", () => ({
  encryptToken: jest.fn((value: string) => `enc:${value}`),
  decryptToken: jest.fn((value: string) =>
    value.startsWith("cipher:") ? value.slice("cipher:".length) : value
  ),
}));

jest.mock("../twurple-auth.service", () => ({
  twurpleAuthService: {
    getAppAuthProvider: jest.fn().mockReturnValue({}),
    getStatus: jest.fn().mockReturnValue({ status: "ok" }),
    getClientId: jest.fn().mockReturnValue("client-id"),
    getClientSecret: jest.fn().mockReturnValue("client-secret"),
  },
}));

describe("TwurpleHelixService", () => {
  let mockApiClientCtor: jest.Mock;
  let mockRefreshingAuthProviderCtor: jest.Mock;
  let mockStaticAuthProviderCtor: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();

    (twurpleHelixService as any).apiClient = null;
    (twurpleHelixService as any).userApiClients.clear();

    mockApiClientCtor = jest.fn().mockImplementation(() => mockHelixApiClientInstance);

    mockRefreshingAuthProviderCtor = jest.fn().mockImplementation(() => ({
      onRefresh: jest.fn(),
      onRefreshFailure: jest.fn(),
      addUserForToken: jest.fn().mockResolvedValue(undefined),
    }));

    mockStaticAuthProviderCtor = jest.fn().mockImplementation(() => ({}));

    (esmImportUtils.importTwurpleApi as jest.Mock).mockResolvedValue({
      ApiClient: mockApiClientCtor,
    });

    (esmImportUtils.importTwurpleAuth as jest.Mock).mockResolvedValue({
      StaticAuthProvider: mockStaticAuthProviderCtor,
      RefreshingAuthProvider: mockRefreshingAuthProviderCtor,
    });

    // ON：paginator 改手動 getNext 逐頁
    mockChannelsApi.getFollowedChannelsPaginated.mockImplementation(() => ({
      getNext: jest.fn().mockResolvedValue([]),
    }));

    (prisma.twitchToken.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    // AAR：世代守衛讀列預設（各測試可覆寫；clearAllMocks 不清實作）
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: "cipher:refresh-token",
    });
    (encryptToken as jest.Mock).mockImplementation((value: string) => `enc:${value}`);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe("user APIs", () => {
    it("maps getUserByLogin response", async () => {
      const creationDate = new Date();
      mockUsersApi.getUserByName.mockResolvedValue({
        id: "1",
        name: "alice",
        displayName: "Alice",
        type: "",
        broadcasterType: "",
        description: "desc",
        profilePictureUrl: "profile",
        offlinePlaceholderUrl: "offline",
        creationDate,
      });

      const result = await twurpleHelixService.getUserByLogin("alice");

      expect(result).toEqual({
        id: "1",
        login: "alice",
        displayName: "Alice",
        type: "",
        broadcasterType: "",
        description: "desc",
        profileImageUrl: "profile",
        offlineImageUrl: "offline",
        createdAt: creationDate,
      });
      // ABA 接線：頭像攝入點要檢查 host 是否在前端白名單
      expect(warnUnknownImageHost).toHaveBeenCalledWith("avatar", "profile");
    });

    it("returns null when getUserByLogin does not find user", async () => {
      mockUsersApi.getUserByName.mockResolvedValue(null);

      const result = await twurpleHelixService.getUserByLogin("missing");

      expect(result).toBeNull();
    });

    it("returns null when getUserByLogin throws", async () => {
      mockUsersApi.getUserByName.mockRejectedValue(new Error("boom"));

      const result = await twurpleHelixService.getUserByLogin("broken");

      expect(result).toBeNull();
      expect(logger.error).toHaveBeenCalled();
    });

    it("returns null when getUserById does not find user", async () => {
      mockUsersApi.getUserById.mockResolvedValue(null);

      const result = await twurpleHelixService.getUserById("missing-id");

      expect(result).toBeNull();
    });

    it("maps getUserById response", async () => {
      const creationDate = new Date();
      mockUsersApi.getUserById.mockResolvedValue({
        id: "2",
        name: "bob",
        displayName: "Bob",
        type: "",
        broadcasterType: "affiliate",
        description: "desc-bob",
        profilePictureUrl: "profile-bob",
        offlinePlaceholderUrl: "offline-bob",
        creationDate,
      });

      const result = await twurpleHelixService.getUserById("2");

      expect(result).toEqual({
        id: "2",
        login: "bob",
        displayName: "Bob",
        type: "",
        broadcasterType: "affiliate",
        description: "desc-bob",
        profileImageUrl: "profile-bob",
        offlineImageUrl: "offline-bob",
        createdAt: creationDate,
      });
    });

    it("returns null when getUserById throws", async () => {
      mockUsersApi.getUserById.mockRejectedValue(new Error("boom"));

      const result = await twurpleHelixService.getUserById("broken-id");

      expect(result).toBeNull();
      expect(logger.error).toHaveBeenCalled();
    });

    it("returns users array", async () => {
      mockUsersApi.getUsersByIds.mockResolvedValue([
        {
          id: "1",
          name: "a",
          displayName: "A",
          type: "",
          broadcasterType: "",
          description: "",
          profilePictureUrl: "",
          offlinePlaceholderUrl: "",
          creationDate: new Date(),
        },
      ]);

      const result = await twurpleHelixService.getUsersByIds(["1"]);

      expect(result).toHaveLength(1);
    });

    it("returns empty array when ids are empty", async () => {
      const result = await twurpleHelixService.getUsersByIds([]);

      expect(result).toEqual([]);
      expect(mockUsersApi.getUsersByIds).not.toHaveBeenCalled();
    });

    it("batches getUsersByIds input when > 100", async () => {
      const ids = Array.from({ length: 120 }, (_, index) => `${index + 1}`);
      mockUsersApi.getUsersByIds.mockResolvedValue([]);

      await twurpleHelixService.getUsersByIds(ids);

      expect(mockUsersApi.getUsersByIds).toHaveBeenCalledTimes(2);
      expect(mockUsersApi.getUsersByIds).toHaveBeenNthCalledWith(1, ids.slice(0, 100));
      expect(mockUsersApi.getUsersByIds).toHaveBeenNthCalledWith(2, ids.slice(100));
    });

    it("returns empty array on getUsersByIds exception", async () => {
      mockUsersApi.getUsersByIds.mockRejectedValue(new Error("Fail"));

      const result = await twurpleHelixService.getUsersByIds(["1"]);

      expect(result).toEqual([]);
    });
  });

  describe("channel and stream APIs", () => {
    it("getChannelInfo returns info", async () => {
      mockChannelsApi.getChannelInfoById.mockResolvedValue({
        id: "1",
        name: "a",
        displayName: "A",
        language: "en",
        gameId: "g1",
        gameName: "G",
        title: "T",
      });

      const result = await twurpleHelixService.getChannelInfo("1");

      expect(result?.broadcasterId).toBe("1");
    });

    it("getChannelInfo returns null when channel missing", async () => {
      mockChannelsApi.getChannelInfoById.mockResolvedValue(null);

      const result = await twurpleHelixService.getChannelInfo("404");

      expect(result).toBeNull();
    });

    it("getChannelInfo returns null on exception", async () => {
      mockChannelsApi.getChannelInfoById.mockRejectedValue(new Error("boom"));

      const result = await twurpleHelixService.getChannelInfo("1");

      expect(result).toBeNull();
      expect(logger.error).toHaveBeenCalled();
    });

    it("getStream returns info", async () => {
      mockStreamsApi.getStreamByUserId.mockResolvedValue({
        id: "s1",
        userId: "1",
        userName: "a",
        userDisplayName: "A",
        gameId: "g1",
        gameName: "G",
        type: "live",
        title: "T",
        viewers: 10,
        startDate: new Date(),
        language: "en",
        thumbnailUrl: "url",
        isMature: false,
      });

      const result = await twurpleHelixService.getStream("1");

      expect(result?.id).toBe("s1");
    });

    it("getStream clamps negative viewers to 0 (AAD 非負 CHECK 前置防護)", async () => {
      mockStreamsApi.getStreamByUserId.mockResolvedValue({
        id: "s-neg",
        userId: "1",
        userName: "a",
        userDisplayName: "A",
        gameId: "g1",
        gameName: "G",
        type: "live",
        title: "T",
        viewers: -3,
        startDate: new Date(),
        language: "en",
        thumbnailUrl: "url",
        isMature: false,
      });

      const result = await twurpleHelixService.getStream("1");

      expect(result?.viewerCount).toBe(0);
      expect(logger.warn).toHaveBeenCalled();
    });

    it("getStream returns null when stream missing", async () => {
      mockStreamsApi.getStreamByUserId.mockResolvedValue(null);

      const result = await twurpleHelixService.getStream("offline");

      expect(result).toBeNull();
    });

    it("getStream returns null on exception", async () => {
      mockStreamsApi.getStreamByUserId.mockRejectedValue(new Error("boom"));

      const result = await twurpleHelixService.getStream("broken");

      expect(result).toBeNull();
      expect(logger.error).toHaveBeenCalled();
    });

    it("getStreamsByUserIds returns empty when ids are empty", async () => {
      const result = await twurpleHelixService.getStreamsByUserIds([]);

      expect(result).toEqual([]);
      expect(mockStreamsApi.getStreamsByUserIds).not.toHaveBeenCalled();
    });

    it("getStreamsByUserIds chunks ids > 100", async () => {
      mockStreamsApi.getStreamsByUserIds.mockImplementation((ids: string[]) =>
        Promise.resolve(
          ids.map((id) => ({
            id: `stream-${id}`,
            userId: id,
            userName: `user-${id}`,
            userDisplayName: `User ${id}`,
            gameId: "1",
            gameName: "Game",
            type: "live",
            title: `Title ${id}`,
            viewers: 100,
            startDate: new Date(),
            language: "en",
            thumbnailUrl: "",
            isMature: false,
          }))
        )
      );

      const ids = Array.from({ length: 120 }, (_, index) => `${index + 1}`);
      const result = await twurpleHelixService.getStreamsByUserIds(ids);

      expect(mockStreamsApi.getStreamsByUserIds).toHaveBeenCalledTimes(2);
      expect(result).toHaveLength(120);
    });

    it("getStreamsByUserIds returns empty on exception", async () => {
      mockStreamsApi.getStreamsByUserIds.mockRejectedValue(new Error("boom"));

      const result = await twurpleHelixService.getStreamsByUserIds(["1"]);

      expect(result).toEqual([]);
      expect(logger.error).toHaveBeenCalled();
    });

    // 第 6 輪審查 FV/FT：Helix 不回應時 Strict 版 15 秒逾時 reject
    it("getStreamsByUserIdsStrict rejects with timeout when Helix never responds", async () => {
      jest.useFakeTimers();
      try {
        mockStreamsApi.getStreamsByUserIds.mockReturnValue(new Promise(() => undefined));
        const pending = twurpleHelixService.getStreamsByUserIdsStrict(["1"]);
        const assertion = expect(pending).rejects.toThrow(/timed out/i);
        await jest.advanceTimersByTimeAsync(15000);
        await assertion;
      } finally {
        jest.useRealTimers();
      }
    });

    it("getStreamsByUserIdsStrict throws on exception instead of returning empty", async () => {
      mockStreamsApi.getStreamsByUserIds.mockRejectedValue(new Error("boom"));

      await expect(twurpleHelixService.getStreamsByUserIdsStrict(["1"])).rejects.toThrow("boom");
    });

    it("getStreamsByUserIdsStrict returns empty without calling API when ids are empty", async () => {
      const result = await twurpleHelixService.getStreamsByUserIdsStrict([]);

      expect(result).toEqual([]);
      expect(mockStreamsApi.getStreamsByUserIds).not.toHaveBeenCalled();
    });

    it("isChannelLive returns true only for live stream type", async () => {
      mockStreamsApi.getStreamByUserId.mockResolvedValueOnce({
        id: "s1",
        userId: "1",
        userName: "a",
        userDisplayName: "A",
        gameId: "g1",
        gameName: "G",
        type: "live",
        title: "T",
        viewers: 10,
        startDate: new Date(),
        language: "en",
        thumbnailUrl: "url",
        isMature: false,
      });
      mockStreamsApi.getStreamByUserId.mockResolvedValueOnce({
        id: "s2",
        userId: "2",
        userName: "b",
        userDisplayName: "B",
        gameId: "g1",
        gameName: "G",
        type: "rerun",
        title: "T",
        viewers: 10,
        startDate: new Date(),
        language: "en",
        thumbnailUrl: "url",
        isMature: false,
      });
      mockStreamsApi.getStreamByUserId.mockResolvedValueOnce(null);

      await expect(twurpleHelixService.isChannelLive("1")).resolves.toBe(true);
      await expect(twurpleHelixService.isChannelLive("2")).resolves.toBe(false);
      await expect(twurpleHelixService.isChannelLive("3")).resolves.toBe(false);
    });

    it("getFollowerCount returns fallback 0 on exception", async () => {
      mockChannelsApi.getChannelFollowerCount.mockRejectedValue(new Error("boom"));

      const result = await twurpleHelixService.getFollowerCount("1");

      expect(result).toBe(0);
      expect(logger.error).toHaveBeenCalled();
    });

    it("getFollowerCount returns count on success", async () => {
      mockChannelsApi.getChannelFollowerCount.mockResolvedValue(777);

      const result = await twurpleHelixService.getFollowerCount("1");

      expect(result).toBe(777);
    });
  });

  describe("getFollowedChannels", () => {
    it("uses tokenInfo branch and reuses cached RefreshingAuthProvider client", async () => {
      const tokenInfo = {
        accessToken: "access-token",
        refreshToken: "refresh-token",
        expiresAt: new Date(Date.now() + 60_000),
        tokenId: "token-1",
      };

      const follows = [
        {
          broadcasterId: "1",
          broadcasterName: "StreamerOne",
          broadcasterDisplayName: "Streamer One",
          followDate: new Date(),
        },
      ];

      mockChannelsApi.getFollowedChannelsPaginated.mockImplementation(() => {
        let served = false;
        return {
          getNext: jest.fn(async () => {
            if (served) return [];
            served = true;
            return follows;
          }),
        };
      });

      const firstResult = await twurpleHelixService.getFollowedChannels(
        "user-1",
        undefined,
        tokenInfo
      );
      const secondResult = await twurpleHelixService.getFollowedChannels(
        "user-1",
        undefined,
        tokenInfo
      );

      expect(firstResult.items).toHaveLength(1);
      expect(firstResult.status).toBe("complete");
      expect(secondResult.items).toHaveLength(1);
      expect(secondResult.status).toBe("complete");
      expect(mockRefreshingAuthProviderCtor).toHaveBeenCalledTimes(1);
      expect(mockApiClientCtor).toHaveBeenCalledTimes(1);
    });

    it("executes onRefresh callback path for tokenInfo client", async () => {
      const tokenInfo = {
        accessToken: "access-token",
        refreshToken: "refresh-token",
        expiresAt: new Date(Date.now() + 120_000),
        tokenId: "token-refresh-success",
      };

      await twurpleHelixService.getFollowedChannels("user-refresh", undefined, tokenInfo);

      const authProvider = mockRefreshingAuthProviderCtor.mock.results[0].value as {
        onRefresh: jest.Mock;
      };
      // XV：工廠 onRefresh 回調為 sync void，呼叫後以 setImmediate flush
      const onRefreshCallback = authProvider.onRefresh.mock.calls[0][0] as (
        userId: string,
        tokenData: { accessToken: string; refreshToken?: string; expiresIn?: number }
      ) => void;

      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
      onRefreshCallback("ignored-user", {
        accessToken: "new-access",
        refreshToken: "new-refresh",
        expiresIn: 120,
      });
      await new Promise((resolve) => setImmediate(resolve));
      nowSpy.mockRestore();

      expect(logger.info).toHaveBeenCalledWith(
        "Twurple Helix",
        expect.stringContaining("Token 已刷新")
      );
    });

    // 第 6 輪審查 IO（GK regression）：列已刪除（count 0）撤銷新 token
    it("revokes refreshed token when token row was deleted (GK)", async () => {
      const tokenInfo = {
        accessToken: "access-token",
        refreshToken: "refresh-token",
        expiresAt: new Date(Date.now() + 120_000),
        tokenId: "token-deleted",
      };
      await twurpleHelixService.getFollowedChannels("user-deleted", undefined, tokenInfo);
      const authProvider = mockRefreshingAuthProviderCtor.mock.results[0].value as {
        onRefresh: jest.Mock;
      };
      // XV：工廠 onRefresh 回調為 sync void，呼叫後以 setImmediate flush
      const onRefreshCallback = authProvider.onRefresh.mock.calls[0][0] as (
        userId: string,
        tokenData: { accessToken: string; refreshToken?: string; expiresIn?: number }
      ) => void;
      // AAR：列消失以 findUnique null 判定（missing），不再靠 count=0
      (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue(null);

      onRefreshCallback("ignored-user", {
        accessToken: "new-access",
        refreshToken: "new-refresh",
        expiresIn: 120,
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(revokeRefreshedTokensAfterRowDeleted).toHaveBeenCalledWith(
        "new-access",
        "new-refresh",
        {
          twitchUserId: "user-deleted",
        }
      );
    });

    it("persists refreshed token data when refresh callback succeeds", async () => {
      const tokenInfo = {
        accessToken: "seed-access-token",
        refreshToken: "seed-refresh-token",
        expiresAt: null,
        tokenId: "token-refresh-persist",
      };

      await twurpleHelixService.getFollowedChannels("user-refresh-persist", undefined, tokenInfo);

      const authProvider = mockRefreshingAuthProviderCtor.mock.results[0].value as {
        onRefresh: jest.Mock;
      };
      // XV：工廠 onRefresh 回調為 sync void，呼叫後以 setImmediate flush
      const onRefreshCallback = authProvider.onRefresh.mock.calls[0][0] as (
        userId: string,
        tokenData: { accessToken: string; refreshToken?: string; expiresIn?: number }
      ) => void;

      (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
        status: "active",
        refreshToken: "cipher:seed-refresh-token",
      });
      onRefreshCallback("ignored-user", {
        accessToken: "fresh-access-token",
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(encryptToken).toHaveBeenCalledWith("fresh-access-token");
      expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith({
        where: {
          id: "token-refresh-persist",
          refreshToken: "cipher:seed-refresh-token",
          status: { not: "revoked" },
        },
        data: {
          accessToken: "enc:fresh-access-token",
          refreshToken: undefined,
          expiresAt: null,
          status: "active",
          failureCount: 0,
          lastValidatedAt: expect.any(Date),
        },
      });
    });

    it("logs error when onRefresh callback fails to update DB", async () => {
      const tokenInfo = {
        accessToken: "access-token",
        refreshToken: "refresh-token",
        expiresAt: null,
        tokenId: "token-refresh-error",
      };

      await twurpleHelixService.getFollowedChannels("user-refresh-error", undefined, tokenInfo);

      const authProvider = mockRefreshingAuthProviderCtor.mock.results[0].value as {
        onRefresh: jest.Mock;
      };
      // XV：工廠 onRefresh 回調為 sync void，呼叫後以 setImmediate flush
      const onRefreshCallback = authProvider.onRefresh.mock.calls[0][0] as (
        userId: string,
        tokenData: { accessToken: string; refreshToken?: string; expiresIn?: number }
      ) => void;

      (prisma.twitchToken.updateMany as jest.Mock).mockRejectedValue(new Error("db-failed"));

      onRefreshCallback("ignored-user", {
        accessToken: "new-access-no-refresh",
      });
      await new Promise((resolve) => setImmediate(resolve));

      const refreshDbErrorCall = (logger.error as jest.Mock).mock.calls.find(
        (call) => call[1] === "刷新後 Token 寫入 DB 失敗"
      );
      expect(refreshDbErrorCall).toBeDefined();
      expect(refreshDbErrorCall?.[0]).toBe("Twurple Helix");
      expect(refreshDbErrorCall?.[2]).toBeTruthy();
    });

    // 第 6 輪審查 DJ N1：刷新失敗回調
    describe("onRefreshFailure (DJ N1)", () => {
      const tokenInfo = {
        accessToken: "access-token",
        refreshToken: "refresh-token-dj",
        expiresAt: null,
        tokenId: "token-dj",
      };

      // XV：onRefreshFailure 回調為 sync void，呼叫後以 setImmediate flush
      async function getFailureCallback(): Promise<(userId: string, error: Error) => void> {
        await twurpleHelixService.getFollowedChannels("user-dj", undefined, tokenInfo);
        const authProvider = mockRefreshingAuthProviderCtor.mock.results[0].value as {
          onRefreshFailure: jest.Mock;
        };
        expect(authProvider.onRefreshFailure).toHaveBeenCalledTimes(1);
        return authProvider.onRefreshFailure.mock.calls[0][0];
      }

      it("marks the token invalid and drops the cached ApiClient on auth errors", async () => {
        const onFailure = await getFailureCallback();
        (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
          status: "active",
          refreshToken: "cipher:refresh-token-dj",
        });
        expect((twurpleHelixService as any).userApiClients.size).toBe(1);

        const authError = Object.assign(new Error("Bad Request"), { statusCode: 400 });
        onFailure("user-dj", authError);
        await new Promise((resolve) => setImmediate(resolve));

        // AAR：世代守衛標記（工廠集合含 refresh-token-dj）
        expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith({
          where: {
            id: "token-dj",
            refreshToken: "cipher:refresh-token-dj",
            status: { not: "revoked" },
          },
          data: { status: "invalid", failureCount: undefined },
        });
        expect((twurpleHelixService as any).userApiClients.size).toBe(0);

        // 下一輪重建 provider，而不是沿用死掉的 ApiClient
        await twurpleHelixService.getFollowedChannels("user-dj", undefined, tokenInfo);
        expect(mockRefreshingAuthProviderCtor).toHaveBeenCalledTimes(2);
      });

      it("only drops the cache (no invalid mark) on non-auth errors", async () => {
        const onFailure = await getFailureCallback();
        // 第 6 輪審查 DK：Twurple 錯誤 message 帶 token 端點 URL（假值）
        const twurpleError = Object.assign(
          new Error(
            "Encountered HTTP status code 503: Service Unavailable\n\nURL: " +
              "https://id.twitch.tv/oauth2/token?client_secret=FAKE_DK_SECRET" +
              "&refresh_token=FAKE_DK_REFRESH"
          ),
          { name: "HttpStatusCodeError", statusCode: 503 }
        );
        onFailure("user-dj", twurpleError);
        await new Promise((resolve) => setImmediate(resolve));

        expect(prisma.twitchToken.updateMany).not.toHaveBeenCalled();
        expect((twurpleHelixService as any).userApiClients.size).toBe(0);
        expect(logger.warn).toHaveBeenCalledWith(
          "Twurple Helix",
          expect.stringContaining("非 auth 錯誤"),
          { name: "HttpStatusCodeError", statusCode: 503 }
        );
        const logged = JSON.stringify((logger.warn as jest.Mock).mock.calls);
        expect(logged).not.toContain("FAKE_DK_SECRET");
        expect(logged).not.toContain("FAKE_DK_REFRESH");
      });

      it("logs when marking the token invalid fails", async () => {
        const onFailure = await getFailureCallback();
        (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
          status: "active",
          refreshToken: "cipher:refresh-token-dj",
        });
        (prisma.twitchToken.updateMany as jest.Mock).mockRejectedValue(new Error("db down"));

        onFailure("user-dj", Object.assign(new Error("x"), { name: "InvalidTokenError" }));
        await new Promise((resolve) => setImmediate(resolve));
        expect(logger.error).toHaveBeenCalledWith(
          "Twurple Helix",
          "標記 token token-dj 為 invalid 失敗",
          expect.any(Error)
        );
      });

      // XV：回調內部同步 throw（logger.warn）須被外層 catch 接住記 log，
      // 不得變 unhandledRejection；拿掉外層 try 本支應變紅。
      it("logs instead of rejecting when the failure handler itself throws", async () => {
        const onFailure = await getFailureCallback();
        const boom = new Error("logger down");
        (logger.warn as jest.Mock).mockImplementationOnce(() => {
          throw boom;
        });

        onFailure("user-dj", Object.assign(new Error("x"), { statusCode: 503 }));
        await new Promise((resolve) => setImmediate(resolve));

        expect((twurpleHelixService as any).userApiClients.size).toBe(0);
        expect(logger.error).toHaveBeenCalledWith(
          "Twurple Helix",
          expect.stringContaining("處理 Token 刷新失敗回調時發生錯誤"),
          boom
        );
      });
    });

    it("uses legacy userAccessToken branch and caches by token prefix", async () => {
      const accessToken = "1234567890abcdefXYZ";

      await twurpleHelixService.getFollowedChannels("user-legacy", accessToken);
      await twurpleHelixService.getFollowedChannels("user-legacy", accessToken);

      expect(mockStaticAuthProviderCtor).toHaveBeenCalledTimes(1);
      expect(mockApiClientCtor).toHaveBeenCalledTimes(1);
      expect(logger.debug).toHaveBeenCalled();
    });

    it("evicts oldest cached user api client when cache limit exceeded", async () => {
      for (let i = 0; i <= 50; i += 1) {
        await twurpleHelixService.getFollowedChannels(
          "legacy-user",
          `token-prefix-${i}-abcdefghijkl`
        );
      }

      expect(mockApiClientCtor).toHaveBeenCalledTimes(51);

      await twurpleHelixService.getFollowedChannels("legacy-user", "token-prefix-0-abcdefghijkl");

      expect(mockApiClientCtor).toHaveBeenCalledTimes(52);
    });

    it("handles missing oldest key during cache eviction defensively", async () => {
      const service = twurpleHelixService as any;
      const rememberUserApiClient = service.rememberUserApiClient.bind(service) as (
        key: string,
        client: unknown
      ) => unknown;
      const cache = service.userApiClients as Map<
        string,
        { apiClient: unknown; lastUsedAt: number }
      >;

      for (let i = 0; i <= 50; i += 1) {
        rememberUserApiClient(`k-${i}`, { id: i });
      }

      const keysSpy = jest
        .spyOn(cache, "keys")
        .mockReturnValue({ next: () => ({ value: undefined }) } as any);

      expect(() => rememberUserApiClient("k-51", { id: 51 })).not.toThrow();
      expect(cache.size).toBeGreaterThan(50);

      keysSpy.mockRestore();
    });

    it("falls back to app client when no user token is provided", async () => {
      await twurpleHelixService.getFollowedChannels("user-app");

      expect((esmImportUtils.importTwurpleApi as jest.Mock).mock.calls.length).toBeGreaterThan(0);
      expect(mockApiClientCtor).toHaveBeenCalled();
    });

    it("stops reading follows when MAX_FOLLOWS is reached", async () => {
      mockChannelsApi.getFollowedChannelsPaginated.mockImplementation(() => {
        let offset = 0;
        return {
          getNext: jest.fn(async () => {
            const page = Array.from({ length: 100 }, (_, j) => {
              const i = offset + j;
              return {
                broadcasterId: `${i}`,
                broadcasterName: `streamer${i}`,
                broadcasterDisplayName: `Streamer ${i}`,
                followDate: new Date(),
              };
            });
            offset += 100;
            return offset <= 2100 ? page : [];
          }),
        };
      });

      const result = await twurpleHelixService.getFollowedChannels(
        "user-max",
        "legacy-token-1234567890123456"
      );

      expect(result.items).toHaveLength(2000);
      expect(result.status).toBe("truncated");
      expect(logger.warn).toHaveBeenCalled();
    });

    // 第 6 輪審查 ON：單頁 getNext 卡住逾時回 error，不誤刪追蹤
    it("returns error status when a follows page times out", async () => {
      jest.useFakeTimers();
      try {
        mockChannelsApi.getFollowedChannelsPaginated.mockImplementation(() => ({
          getNext: jest.fn(() => new Promise(() => undefined)),
        }));

        const promise = twurpleHelixService.getFollowedChannels(
          "user-timeout",
          "legacy-token-1234"
        );
        await jest.advanceTimersByTimeAsync(15000);
        const result = await promise;

        expect(result).toEqual({ items: [], status: "error" });
      } finally {
        jest.useRealTimers();
      }
    });

    // 第 6 輪審查 OP：addUserForToken 卡住逾時回 error，不卡 sync 槽
    it("returns error status when addUserForToken times out", async () => {
      jest.useFakeTimers();
      try {
        mockRefreshingAuthProviderCtor.mockImplementation(() => ({
          onRefresh: jest.fn(),
          onRefreshFailure: jest.fn(),
          addUserForToken: jest.fn(() => new Promise(() => undefined)),
        }));
        const tokenInfo = {
          accessToken: "access-token",
          refreshToken: "refresh-token",
          expiresAt: new Date(Date.now() + 120_000),
          tokenId: "token-adduser-timeout",
        };

        const promise = twurpleHelixService.getFollowedChannels(
          "user-adduser",
          undefined,
          tokenInfo
        );
        await jest.advanceTimersByTimeAsync(15000);
        const result = await promise;

        expect(result).toEqual({ items: [], status: "error" });
      } finally {
        jest.useRealTimers();
      }
    });

    it("returns empty array when paginator creation throws", async () => {
      mockChannelsApi.getFollowedChannelsPaginated.mockImplementation(() => {
        throw new Error("paginator-failed");
      });

      const result = await twurpleHelixService.getFollowedChannels(
        "user-fail",
        "legacy-token-1234"
      );

      expect(result).toEqual({ items: [], status: "error" });
      expect(logger.error).toHaveBeenCalled();
    });
  });

  describe("getChannelSnapshotsByIds", () => {
    it("returns empty for empty input", async () => {
      const result = await twurpleHelixService.getChannelSnapshotsByIds([]);

      expect(result).toEqual([]);
      expect(mockUsersApi.getUsersByIds).not.toHaveBeenCalled();
      expect(mockStreamsApi.getStreamsByUserIds).not.toHaveBeenCalled();
    });

    it("fetches snapshots in chunks when ids exceed 100", async () => {
      mockUsersApi.getUsersByIds.mockImplementation((ids: string[]) =>
        Promise.resolve(
          ids.map((id) => ({
            id,
            name: `user-${id}`,
            displayName: `User ${id}`,
            type: "",
            broadcasterType: "",
            description: "",
            profilePictureUrl: "",
            offlinePlaceholderUrl: "",
            creationDate: new Date(),
          }))
        )
      );

      mockStreamsApi.getStreamsByUserIds.mockImplementation((ids: string[]) =>
        Promise.resolve(
          ids.slice(0, 2).map((id) => ({
            id: `stream-${id}`,
            userId: id,
            userName: `user-${id}`,
            userDisplayName: `User ${id}`,
            gameId: "1",
            gameName: "Game",
            type: "live",
            title: `Title ${id}`,
            viewers: 100,
            startDate: new Date(),
            language: "zh",
            thumbnailUrl: "",
            isMature: false,
          }))
        )
      );

      const ids = [...Array.from({ length: 120 }, (_, index) => `${index + 1}`), "1", "", "2"];
      const result = await twurpleHelixService.getChannelSnapshotsByIds(ids);

      expect(mockUsersApi.getUsersByIds).toHaveBeenCalledTimes(2);
      expect(mockStreamsApi.getStreamsByUserIds).toHaveBeenCalledTimes(2);
      expect(result).toHaveLength(120);
      expect(result[0].broadcasterId).toBe("1");
    });

    it("rethrows on snapshots exception so callers count failure (VU ERR-2)", async () => {
      jest
        .spyOn(twurpleHelixService, "getUsersByIdsStrict")
        .mockRejectedValueOnce(new Error("boom"));

      await expect(twurpleHelixService.getChannelSnapshotsByIds(["1", "2"])).rejects.toThrow(
        "boom"
      );
    });
  });

  describe("health and status", () => {
    it("healthCheck returns true when twitch user lookup succeeds", async () => {
      jest.spyOn(twurpleHelixService, "getUserByLogin").mockResolvedValueOnce({
        id: "1",
        login: "twitch",
        displayName: "Twitch",
        type: "",
        broadcasterType: "",
        description: "",
        profileImageUrl: "",
        offlineImageUrl: "",
        createdAt: new Date(),
      });

      await expect(twurpleHelixService.healthCheck()).resolves.toBe(true);
    });

    it("healthCheck returns false when getUserByLogin throws", async () => {
      jest.spyOn(twurpleHelixService, "getUserByLogin").mockRejectedValueOnce(new Error("boom"));

      await expect(twurpleHelixService.healthCheck()).resolves.toBe(false);
    });

    it("getStatus reflects api client initialization", async () => {
      const before = twurpleHelixService.getStatus();
      expect(before.initialized).toBe(false);

      mockUsersApi.getUserByName.mockResolvedValue(null);
      await twurpleHelixService.getUserByLogin("twitch");

      const after = twurpleHelixService.getStatus();
      expect(after.initialized).toBe(true);
    });
  });
});
