jest.mock("../twitch-chat.service", () => ({
  twurpleChatService: {
    initialize: jest.fn(),
    joinChannel: jest.fn(),
    leaveChannel: jest.fn(),
    getStatus: jest.fn().mockReturnValue({ connected: true }),
  },
}));

jest.mock("../twitch-helix.service", () => ({
  twurpleHelixService: {
    healthCheck: jest.fn().mockResolvedValue(true),
    getChannelSnapshotsByIds: jest.fn().mockResolvedValue([]),
    getStreamsByUserIds: jest.fn().mockResolvedValue([]),
    getStreamsByUserIdsStrict: jest.fn().mockResolvedValue([]),
    getStatus: jest.fn().mockReturnValue({ status: "healthy" }),
  },
}));

jest.mock("../../jobs/auto-join-live-channels.job", () => ({
  autoJoinLiveChannelsJob: {
    start: jest.fn(),
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import { autoJoinLiveChannelsJob } from "../../jobs/auto-join-live-channels.job";
import { logger } from "../../utils/logger";
import { twurpleChatService } from "../twitch-chat.service";
import { twurpleHelixService } from "../twitch-helix.service";
import { UnifiedTwitchService } from "../unified-twitch.service";

describe("UnifiedTwitchService", () => {
  let service: UnifiedTwitchService;

  beforeEach(() => {
    service = new UnifiedTwitchService();
    jest.clearAllMocks();
  });

  describe("initialize", () => {
    it("logs healthy helix path and only starts cache cleanup timer once", async () => {
      const setIntervalSpy = jest.spyOn(global, "setInterval");

      await service.initialize();
      await service.initialize();

      expect(logger.info).toHaveBeenCalledWith("Twitch Service", "Helix API 連線正常（Twurple）");
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);

      clearInterval((service as any).cacheCleanupTimer);
      (service as any).cacheCleanupTimer = null;
      setIntervalSpy.mockRestore();
    });

    it("starts chat and logs a warning when helix health check fails", async () => {
      (twurpleHelixService.healthCheck as jest.Mock).mockResolvedValue(false);

      await service.initialize();

      expect(twurpleChatService.initialize).toHaveBeenCalledTimes(1);
      // auto-join 改由 server 組合根顯式啟動，initialize 不再啟動
      expect(autoJoinLiveChannelsJob.start).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "Twitch Service",
        "Helix API 連線失敗，部分功能可能無法使用"
      );
    });

    it("skips unref when timer handle does not expose it", async () => {
      const setIntervalSpy = jest
        .spyOn(global, "setInterval")
        .mockReturnValue({} as unknown as NodeJS.Timeout);

      await service.initialize();

      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      (service as any).cacheCleanupTimer = null;
      setIntervalSpy.mockRestore();
    });
  });

  describe("getChannelInfoByIds", () => {
    it("returns empty map for empty input", async () => {
      const result = await service.getChannelInfoByIds([]);
      expect(result.size).toBe(0);
      expect(twurpleHelixService.getChannelSnapshotsByIds).not.toHaveBeenCalled();
    });

    it("uses cache and transforms snapshot payload", async () => {
      const now = Date.now();
      (service as any).channelInfoByIdCache.set("cache-id", {
        value: {
          id: "cache-id",
          login: "cache_login",
          displayName: "Cache",
          avatarUrl: "a",
          isLive: true,
          followerCount: 1,
        },
        expiresAt: now + 10_000,
      });

      (twurpleHelixService.getChannelSnapshotsByIds as jest.Mock).mockResolvedValue([
        {
          broadcasterId: "missing-id",
          broadcasterLogin: "missing_login",
          broadcasterName: "Missing Name",
          gameName: "Just Chatting",
          title: "Now Live",
          isLive: true,
        },
      ]);

      const result = await service.getChannelInfoByIds(["cache-id", "missing-id", "cache-id"]);

      expect(twurpleHelixService.getChannelSnapshotsByIds).toHaveBeenCalledWith(["missing-id"]);
      expect(result.get("cache-id")?.displayName).toBe("Cache");
      expect(result.get("missing-id")).toEqual({
        id: "missing-id",
        login: "missing_login",
        displayName: "Missing Name",
        avatarUrl: "",
        isLive: true,
        currentGame: "Just Chatting",
        streamTitle: "Now Live",
        followerCount: 0,
      });
    });

    it("stores null for ids with missing snapshot and skips them in result", async () => {
      (twurpleHelixService.getChannelSnapshotsByIds as jest.Mock).mockResolvedValue([]);

      const result = await service.getChannelInfoByIds(["no-snapshot"]);
      const cacheEntry = (service as any).channelInfoByIdCache.get("no-snapshot");

      expect(result.has("no-snapshot")).toBe(false);
      expect(cacheEntry?.value).toBeNull();
    });

    it("returns early when all ids are served by cache", async () => {
      const now = Date.now();
      (service as any).channelInfoByIdCache.set("cache-only", {
        value: {
          id: "cache-only",
          login: "cache_only",
          displayName: "Cache Only",
          avatarUrl: "cache-avatar",
          isLive: false,
          followerCount: 9,
        },
        expiresAt: now + 10_000,
      });
      (service as any).channelInfoByIdCache.set("expired-only", {
        value: {
          id: "expired-only",
          login: "expired",
          displayName: "Expired",
          avatarUrl: "expired-avatar",
          isLive: false,
          followerCount: 1,
        },
        expiresAt: now - 1,
      });
      const result = await service.getChannelInfoByIds(["cache-only"]);

      expect(twurpleHelixService.getChannelSnapshotsByIds).not.toHaveBeenCalled();
      expect(result.get("cache-only")?.displayName).toBe("Cache Only");
    });

    it("evicts expired entry before snapshot fetch", async () => {
      const now = Date.now();
      (service as any).channelInfoByIdCache.set("expired-only", {
        value: {
          id: "expired-only",
          login: "expired",
          displayName: "Expired",
          avatarUrl: "expired-avatar",
          isLive: false,
          followerCount: 1,
        },
        expiresAt: now - 1,
      });

      (twurpleHelixService.getChannelSnapshotsByIds as jest.Mock).mockResolvedValue([]);

      await service.getChannelInfoByIds(["expired-only"]);

      expect(twurpleHelixService.getChannelSnapshotsByIds).toHaveBeenCalledWith(["expired-only"]);
      expect((service as any).channelInfoByIdCache.get("expired-only")?.value).toBeNull();
    });
  });

  describe("chat and live status", () => {
    it("passes through stream batch provider", async () => {
      (twurpleHelixService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        { userId: "10" },
      ]);

      const streams = await service.getStreamsByUserIdsStrict(["10"]);

      expect(streams).toEqual([{ userId: "10" }]);
    });

    it("periodic cleanup removes expired cache entries", async () => {
      jest.useFakeTimers();

      const localService = new UnifiedTwitchService();
      const now = Date.now();
      (localService as any).channelInfoByIdCache.set("alive", {
        value: {
          id: "alive",
          login: "alive",
          displayName: "Alive",
          avatarUrl: "a",
          isLive: false,
          followerCount: 0,
        },
        expiresAt: now + 120_000,
      });
      (localService as any).channelInfoByIdCache.set("expired", {
        value: null,
        expiresAt: now - 1,
      });

      await localService.initialize();
      jest.advanceTimersByTime(60_000);

      expect((localService as any).channelInfoByIdCache.has("expired")).toBe(false);
      expect((localService as any).channelInfoByIdCache.has("alive")).toBe(true);

      clearInterval((localService as any).cacheCleanupTimer);
      (localService as any).cacheCleanupTimer = null;
      jest.useRealTimers();
    });

    it("forced cleanup trims oversized cache and handles empty-key edge branch", () => {
      const localService = new UnifiedTwitchService();
      const anyService = localService as any;
      const realCache = anyService.channelInfoByIdCache;

      anyService.channelInfoByIdCache = {
        size: 1,
        set: jest.fn(),
        get: jest.fn(),
        has: jest.fn(),
        delete: jest.fn(),
        keys: () => ({ next: () => ({ value: undefined }) }),
        [Symbol.iterator]: function* () {
          yield* [];
        },
      };
      anyService.channelInfoByIdMaxEntries = 0;

      anyService.cleanupChannelInfoCacheIfNeeded(true);

      expect(anyService.channelInfoByIdCache.delete).not.toHaveBeenCalled();

      anyService.channelInfoByIdCache = realCache;
    });

    it("cleanup returns early when under limits and within interval", () => {
      const localService = new UnifiedTwitchService();
      const anyService = localService as any;

      anyService.channelInfoByIdCache.set("soon-expired", {
        value: null,
        expiresAt: Date.now() - 1,
      });
      anyService.lastChannelInfoCleanupAt = Date.now();
      anyService.channelInfoByIdMaxEntries = 2000;

      anyService.cleanupChannelInfoCacheIfNeeded(false);

      expect(anyService.channelInfoByIdCache.has("soon-expired")).toBe(true);
    });

    it("forced cleanup removes expired entries and oldest overflow entry", () => {
      const localService = new UnifiedTwitchService();
      const anyService = localService as any;
      const now = Date.now();

      anyService.channelInfoByIdCache.set("expired-key", {
        value: null,
        expiresAt: now - 1,
      });
      anyService.cleanupChannelInfoCacheIfNeeded(true);
      expect(anyService.channelInfoByIdCache.has("expired-key")).toBe(false);

      anyService.channelInfoByIdMaxEntries = 0;
      anyService.channelInfoByIdCache.set("oldest-key", {
        value: {
          id: "oldest-key",
          login: "oldest",
          displayName: "Oldest",
          avatarUrl: "o",
          isLive: false,
          followerCount: 0,
        },
        expiresAt: now + 30_000,
      });

      anyService.cleanupChannelInfoCacheIfNeeded(true);
      expect(anyService.channelInfoByIdCache.has("oldest-key")).toBe(false);
    });
  });
});
