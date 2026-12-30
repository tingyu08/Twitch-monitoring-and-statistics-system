// mock prisma/Helix/crypto 的跨模組接線測試，非真 DB 整合（真 DB 見 http-db.pg.test.ts）。
import { SyncUserFollowsJob } from "../../jobs/sync-user-follows.job";
import { flushPendingFollowSyncMaintenance } from "../../services/summary-refresh-queue.service";
import { prisma } from "../../db/prisma";
import { twurpleHelixService } from "../../services/twitch-helix.service";
import { logger } from "../../utils/logger";

// Mock dependencies
const mockPrismaTransaction = {
  $executeRaw: jest.fn().mockResolvedValue(1),
  // 資格檢查 FOR SHARE 預設合格
  $queryRaw: jest.fn().mockResolvedValue([{ id: "eligible" }]),
  streamer: {
    upsert: jest.fn(),
    findMany: jest.fn().mockResolvedValue([
      { id: "s_ext1", twitchUserId: "ext1" },
      { id: "s_ext2", twitchUserId: "ext2" },
    ]),
  },
  channel: {
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    findMany: jest.fn().mockResolvedValue([
      { id: "ch_ext1", twitchChannelId: "ext1", isMonitored: true, streamerId: "s_ext1" },
      { id: "ch_ext2", twitchChannelId: "ext2", isMonitored: true, streamerId: "s_ext2" },
    ]),
  },
  userFollow: { createMany: jest.fn(), deleteMany: jest.fn() },
};

jest.mock("../../services/twitch-helix.service", () => ({
  twurpleHelixService: {
    getFollowedChannels: jest.fn(),
  },
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn().mockResolvedValue([]),
    $executeRaw: jest.fn().mockResolvedValue(1),
    twitchToken: {
      findMany: jest.fn(),
    },
    viewerChannelLifetimeStats: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    channel: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      count: jest.fn().mockResolvedValue(0),
    },
    userFollow: {
      findMany: jest.fn(),
      create: jest.fn(),
      createMany: jest.fn(),
      upsert: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    streamer: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      upsert: jest.fn(),
    },
    streamSession: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    $transaction: jest.fn((callback) => callback(mockPrismaTransaction)),
  },
}));

jest.mock("../../utils/crypto.utils", () => ({
  decryptToken: jest.fn((token) => token),
  encryptToken: jest.fn((token) => token),
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn((...args) => console.error(...args)),
    debug: jest.fn(),
  },
}));

// execute 會 scheduleSummaryRefresh 排 debounce timer 並
// 持久化待刷新狀態；補 mock 與 afterAll flush，避免寫真實
// backend/tmp 狀態檔跨次污染、timer 環境拆掉後 import p-limit
jest.mock("fs/promises", () => ({
  readFile: jest.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
  writeFile: jest.fn().mockResolvedValue(undefined),
  rename: jest.fn().mockResolvedValue(undefined),
  mkdir: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../utils/esm-import", () => ({
  importPLimit: jest.fn(async () => ({
    default: () => (fn: () => Promise<unknown>) => fn(),
  })),
}));
jest.mock("../../utils/redis-client", () => ({
  isRedisEnabled: jest.fn().mockReturnValue(false),
  redisGetJsonRaw: jest.fn(),
  redisMergeFollowSyncState: jest.fn().mockResolvedValue(null),
}));
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { delete: jest.fn(), invalidateTag: jest.fn().mockResolvedValue(1) },
}));
jest.mock("../../modules/viewer/viewer.service", () => ({
  refreshViewerChannelSummaryForViewer: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../services/twurple-eventsub.service", () => ({
  twurpleEventSubService: { reconcileSubscriptions: jest.fn().mockResolvedValue(undefined) },
}));

describe("Sync User Follows Job", () => {
  let job: SyncUserFollowsJob;

  afterAll(async () => {
    await flushPendingFollowSyncMaintenance();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    job = new SyncUserFollowsJob();
    job["isRunning"] = false;
  });

  describe("execute", () => {
    it("should skip if already running", async () => {
      job["isRunning"] = true;

      const result = await job.execute();

      expect(result.usersProcessed).toBe(0);
      expect(prisma.twitchToken.findMany).not.toHaveBeenCalled();
    });

    it("should process users with user:read:follows scope", async () => {
      // Mock: 1 streamer with follows scope
      (prisma.twitchToken.findMany as jest.Mock)
        .mockResolvedValueOnce([
          {
            streamerId: "s1",
            streamer: { twitchUserId: "twitch123" },
            accessToken: "token123",
          },
        ])
        .mockResolvedValueOnce([]); // No viewers

      // Mock: Twitch returns 2 followed channels
      (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
        items: [
          {
            broadcasterId: "ext1",
            broadcasterLogin: "external_streamer_1",
            broadcasterName: "External Streamer 1",
            followedAt: new Date(),
          },
          {
            broadcasterId: "ext2",
            broadcasterLogin: "external_streamer_2",
            broadcasterName: "External Streamer 2",
            followedAt: new Date(),
          },
        ],
        status: "complete",
      });

      // Mock: No existing follows in DB
      (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([]);

      // Mock: Channels/Streamers don't exist yet (for batch fetching)
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.streamer.findMany as jest.Mock).mockResolvedValue([]);

      // Mock: Upsert Streamer (Transaction) - Dynamic return
      (mockPrismaTransaction.streamer.upsert as jest.Mock).mockImplementation((args) =>
        Promise.resolve({
          id: `s_${args.where.twitchUserId}`,
          twitchUserId: args.where.twitchUserId,
        })
      );

      // Mock: Channel creation (Transaction)
      (mockPrismaTransaction.channel.create as jest.Mock).mockImplementation((args) =>
        Promise.resolve({
          ...args.data,
          id: `ch_${args.data.twitchChannelId}`,
        })
      );

      // Mock: UserFollow creation（在 tx 內執行；
      // 前兩次 $executeRaw 是 streamer/channel batch upsert，第三次是 follow INSERT）
      (mockPrismaTransaction.$executeRaw as jest.Mock)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(1)
        .mockResolvedValueOnce(2);

      const result = await job.execute();

      // Debugging failure
      if (result.usersProcessed === 0) {
        console.log("Logger Error Calls:", (logger.error as jest.Mock).mock.calls);
      }

      expect(result.usersProcessed).toBe(1);
      expect(result.channelsCreated).toBe(2);
      expect(result.followsCreated).toBe(2);
      expect(mockPrismaTransaction.$executeRaw).toHaveBeenCalled();
    });

    it("should not create duplicate channels when already exists", async () => {
      (prisma.twitchToken.findMany as jest.Mock)
        .mockResolvedValueOnce([
          {
            streamerId: "s1",
            streamer: { twitchUserId: "twitch123" },
            accessToken: "token123",
          },
        ])
        .mockResolvedValueOnce([]);

      (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
        items: [
          {
            broadcasterId: "ext1",
            broadcasterLogin: "existing_channel",
            broadcasterName: "Existing Channel",
            followedAt: new Date(),
          },
        ],
        status: "complete",
      });

      (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([]);

      // Channel already exists (Batch Fetch)
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        {
          id: "existing-ch1",
          twitchChannelId: "ext1",
          channelName: "existing_channel",
          source: "external",
          isMonitored: true,
        },
      ]);

      // Streamer exists
      (prisma.streamer.findMany as jest.Mock).mockResolvedValue([
        {
          id: "s_ext1",
          twitchUserId: "ext1",
        },
      ]);

      // Mock: UserFollow upsert
      (prisma.userFollow.upsert as jest.Mock).mockResolvedValue({ id: "uf1" });

      const result = await job.execute();

      expect(result.channelsCreated).toBe(0);
      expect(result.followsCreated).toBe(1);
      // follow INSERT 在 tx 內，恰一次（不重建既有頻道）
      expect(mockPrismaTransaction.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it("should remove unfollowed channel relationships", async () => {
      (prisma.twitchToken.findMany as jest.Mock)
        .mockResolvedValueOnce([
          {
            streamerId: "s1",
            streamer: { twitchUserId: "twitch123" },
            accessToken: "token123",
          },
        ])
        .mockResolvedValueOnce([]);

      // User no longer follows any channels
      (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
        items: [],
        status: "complete",
      });

      // But has existing follow in DB
      (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([
        {
          id: "uf1",
          userId: "s1",
          channelId: "ch1",
          channel: { twitchChannelId: "old-channel" },
        },
      ]);

      (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.streamer.findMany as jest.Mock).mockResolvedValue([]);

      // Mock deleteMany
      (prisma.userFollow.deleteMany as jest.Mock).mockResolvedValue({ count: 1 });

      const result = await job.execute();

      expect(result.followsRemoved).toBe(1);
      expect(prisma.userFollow.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ["uf1"] } },
      });
    });

    it("should deactivate orphaned external channels", async () => {
      (prisma.twitchToken.findMany as jest.Mock)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);

      // Orphaned external channel exists
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        {
          id: "orphan-ch1",
          twitchChannelId: "orphan1",
          source: "external",
          isMonitored: true,
        },
      ]);

      // 停用與重設直播狀態改在 transaction 內執行
      mockPrismaTransaction.channel.updateMany.mockResolvedValueOnce({ count: 1 });

      const result = await job.execute();

      // 同一輪也要恢復仍在觀眾清單上的停用頻道
      expect(prisma.channel.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ isMonitored: true }) })
      );
      expect(result.usersFailed).toBe(0);
      expect(result.channelsDeactivated).toBe(1);
      expect(mockPrismaTransaction.channel.updateMany).toHaveBeenCalledWith({
        where: {
          id: { in: ["orphan-ch1"] },
          source: "external",
          isMonitored: true,
          userFollows: { none: {} },
          OR: [{ streamerId: null }, { viewerLifetimeStats: { none: {} } }],
        },
        data: {
          isMonitored: false,
          isLive: false,
          currentViewerCount: 0,
          currentStreamStartedAt: null,
          lastLiveCheckAt: null,
        },
      });
      // 關閉 session 走 stream-session 上限版 SQL（$queryRaw
      // RETURNING 實際關閉場次），avgViewers 以 stream_metrics
      // 真平均回寫、無 metrics 保留原值；關閉場次同交易排
      // watch-time 重算待辦（$executeRaw INSERT）
      const bulkCall = mockPrismaTransaction.$queryRaw.mock.calls.find(
        ([arg]: [{ strings?: string[] }]) =>
          arg.strings?.join("?").includes("UPDATE stream_sessions")
      );
      expect(bulkCall).toBeDefined();
      const normalized = (bulkCall[0].strings as string[]).join("?").replace(/\s+/g, " ");
      expect(normalized).toContain('"avgViewers" = COALESCE(e.avg_viewers, s."avgViewers")');
      expect(normalized).toContain('ROUND(AVG("viewerCount"))::integer AS avg_viewers');
      expect(normalized).toContain('WHERE "streamSessionId" = ss.id');
      expect(normalized).toContain('"isMonitored" = false');
      expect(normalized).toContain("RETURNING s.id");
      const enqueueCall = mockPrismaTransaction.$executeRaw.mock.calls.find(
        ([arg]: [{ strings?: string[] }]) =>
          arg.strings?.join("?").includes("INSERT INTO watch_time_recalc_queue")
      );
      expect(enqueueCall).toBeDefined();
    });

    it("should re-enable monitoring for inactive channel when followed again", async () => {
      (prisma.twitchToken.findMany as jest.Mock)
        .mockResolvedValueOnce([
          {
            streamerId: "s1",
            streamer: { twitchUserId: "twitch123" },
            accessToken: "token123",
          },
        ])
        .mockResolvedValueOnce([]);

      (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
        items: [
          {
            broadcasterId: "inactive-ch",
            broadcasterLogin: "reactivated_channel",
            broadcasterName: "Reactivated Channel",
            followedAt: new Date(),
          },
        ],
        status: "complete",
      });

      (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([]);

      // Channel exists but is inactive (Batch Fetch)
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        {
          id: "inactive-ch1",
          twitchChannelId: "inactive-ch",
          isMonitored: false,
          source: "external",
        },
      ]);

      (prisma.streamer.findMany as jest.Mock).mockResolvedValue([
        {
          id: "s_inactive",
          twitchUserId: "inactive-ch",
        },
      ]);

      (mockPrismaTransaction.channel.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
      (prisma.userFollow.upsert as jest.Mock).mockResolvedValue({ id: "uf1" });

      const result = await job.execute();

      expect(mockPrismaTransaction.channel.updateMany).toHaveBeenCalledWith({
        // 只重設真的停用中的列
        where: {
          id: { in: ["inactive-ch1"] },
          isMonitored: false,
          twitchChannelId: { not: { startsWith: "DELETED_CHANNEL_" } },
        },
        // 重新啟用時清空 lastLiveCheckAt，讓直播狀態 job 本輪必查
        // 重新啟用一併重設直播快取
        data: {
          isMonitored: true,
          lastLiveCheckAt: null,
          isLive: false,
          currentViewerCount: 0,
          currentStreamStartedAt: null,
        },
      });
      expect(result.followsCreated).toBe(1);
    });
  });

  describe("Edge Cases", () => {
    it("should handle Twitch API errors gracefully", async () => {
      (prisma.twitchToken.findMany as jest.Mock)
        .mockResolvedValueOnce([
          {
            streamerId: "s1",
            streamer: { twitchUserId: "twitch123" },
            accessToken: "token123",
          },
        ])
        .mockResolvedValueOnce([]);

      (twurpleHelixService.getFollowedChannels as jest.Mock).mockRejectedValue(
        new Error("Twitch API Error")
      );

      (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);

      // Should not throw, just log error and continue
      const result = await job.execute();

      expect(result.usersProcessed).toBe(0); // Failed user not counted
    });

    it("should handle multiple users following same channel", async () => {
      // Two streamers
      (prisma.twitchToken.findMany as jest.Mock)
        .mockResolvedValueOnce([
          {
            streamerId: "s1",
            streamer: { twitchUserId: "twitch1" },
            accessToken: "token1",
          },
          {
            streamerId: "s2",
            streamer: { twitchUserId: "twitch2" },
            accessToken: "token2",
          },
        ])
        .mockResolvedValueOnce([]);

      // Both follow the same channel
      (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
        items: [
          {
            broadcasterId: "shared-ch",
            broadcasterLogin: "shared_channel",
            broadcasterName: "Shared Channel",
            followedAt: new Date(),
          },
        ],
        status: "complete",
      });

      (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([]);

      // Batch Fetch: Channel exists
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        {
          id: "shared-ch1",
          twitchChannelId: "shared-ch",
          channelName: "shared_channel",
          source: "external",
          isMonitored: true,
        },
      ]);

      (prisma.streamer.findMany as jest.Mock).mockResolvedValue([
        {
          id: "s_shared",
          twitchUserId: "shared-ch",
        },
      ]);

      // Mock: UserFollow upsert for each user
      (prisma.userFollow.upsert as jest.Mock).mockResolvedValue({ id: "uf1" });

      const result = await job.execute();

      expect(result.usersProcessed).toBe(2);
      expect(result.channelsCreated).toBe(0); // Already exists
      expect(result.followsCreated).toBe(2); // Both users have follow records (1 per user)
    });

    it("should not delete follows when the follow list is incomplete (error)", async () => {
      (prisma.twitchToken.findMany as jest.Mock)
        .mockResolvedValueOnce([
          {
            streamerId: "s1",
            streamer: { twitchUserId: "twitch123" },
            accessToken: "token123",
          },
        ])
        .mockResolvedValueOnce([]);

      // Twitch API failed midway: partial list, must not be used for deletion
      (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
        items: [],
        status: "error",
      });

      // But has existing follow in DB
      (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([
        {
          id: "uf1",
          userId: "s1",
          channelId: "ch1",
          channel: { twitchChannelId: "old-channel" },
        },
      ]);

      (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.streamer.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.userFollow.deleteMany as jest.Mock).mockResolvedValue({ count: 1 });

      const result = await job.execute();

      expect(result.followsRemoved).toBe(0);
      expect(result.usersFailed).toBe(1);
      expect(result.usersProcessed).toBe(0);
      expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
    });

    it("should not delete follows when the follow list is truncated", async () => {
      (prisma.twitchToken.findMany as jest.Mock)
        .mockResolvedValueOnce([
          {
            streamerId: "s1",
            streamer: { twitchUserId: "twitch123" },
            accessToken: "token123",
          },
        ])
        .mockResolvedValueOnce([]);

      // List truncated at MAX_FOLLOWS: known incomplete, must not be used for deletion
      (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
        items: [
          {
            broadcasterId: "ext1",
            broadcasterLogin: "external_streamer_1",
            broadcasterName: "External Streamer 1",
            followedAt: new Date(),
          },
        ],
        status: "truncated",
      });

      (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([
        {
          id: "uf1",
          userId: "s1",
          channelId: "ch1",
          channel: { twitchChannelId: "old-channel" },
        },
      ]);

      (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.streamer.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.userFollow.deleteMany as jest.Mock).mockResolvedValue({ count: 1 });

      const result = await job.execute();

      expect(result.followsRemoved).toBe(0);
      expect(result.usersTruncated).toBe(1);
      expect(result.usersProcessed).toBe(1);
      expect(result.usersFailed).toBe(0);
      expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
    });
  });
});
