import { streamStatusJob } from "../../jobs/stream-status.job";
import { channelStatsSyncJob } from "../../jobs/channel-stats-sync.job";
import { prisma } from "../../db/prisma";
import { unifiedTwitchService } from "../../services/unified-twitch.service";

jest.mock("../../services/unified-twitch.service", () => ({
  unifiedTwitchService: {
    getStreamsByUserIds: jest.fn(),
    getStreamsByUserIdsStrict: jest.fn(),
    getChannelInfo: jest.fn(),
    getChannelInfoById: jest.fn(),
    getChannelInfoByIds: jest.fn(),
  },
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    $executeRaw: jest.fn().mockResolvedValue(1),
    // 第 6 輪審查 EU：createStreamSession 改 interactive transaction
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const { prisma: mockPrisma } = jest.requireMock("../../db/prisma") as {
        prisma: unknown;
      };
      return fn(mockPrisma);
    }),
    channel: {
      findMany: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      count: jest.fn().mockResolvedValue(0),
    },
    streamSession: {
      create: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      // TH：updateStreamSession 改 updateMany（endedAt:null 條件）
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
    },
    streamMetric: {
      create: jest.fn(),
    },
    channelDailyStat: {
      upsert: jest.fn(),
    },
  },
}));

jest.mock("../../utils/memory-monitor", () => ({
  memoryMonitor: {
    isOverLimit: jest.fn().mockReturnValue(false),
    isNearLimit: jest.fn().mockReturnValue(false),
  },
}));

describe("Story 3.3: Jobs Integration", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (channelStatsSyncJob as any).isRunning = false;
    (streamStatusJob as any).isRunning = false;
  });

  describe("StreamStatusJob", () => {
    it("should create new session when stream goes live", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        { id: "c1", twitchChannelId: "t1", channelName: "User" },
      ]);
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue(null);
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]); // Mock active sessions
      (prisma.streamSession.create as jest.Mock).mockResolvedValue({ id: "s1" });
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        {
          id: "s1",
          userId: "t1",
          userName: "User",
          title: "Live",
          gameName: "Game",
          viewerCount: 10,
          startedAt: new Date(),
        },
      ]);

      await streamStatusJob.execute();

      expect(prisma.streamSession.create).toHaveBeenCalled();
    });

    it("should update session if already live", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        { id: "c1", twitchChannelId: "t1", channelName: "User" },
      ]);
      (prisma.streamSession.findFirst as jest.Mock).mockResolvedValue({
        id: "s1",
        peakViewers: 10,
        avgViewers: 10,
      });
      (prisma.streamSession.findUnique as jest.Mock).mockResolvedValue({
        id: "s1",
        peakViewers: 10,
        avgViewers: 10,
      });
      // 第 6 輪審查 BN：job 會比對 session/stream 的 startedAt 判斷重開台，fixture 需提供
      const startedAt = new Date("2026-03-11T10:00:00.000Z");
      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([
        { id: "s1", channelId: "c1", startedAt },
      ]); // Mock active sessions
      (prisma.streamSession.upsert as jest.Mock).mockResolvedValue({ id: "s1" });
      (unifiedTwitchService.getStreamsByUserIdsStrict as jest.Mock).mockResolvedValue([
        {
          id: "s1",
          userId: "t1",
          title: "Live",
          gameName: "Game",
          viewerCount: 20,
          startedAt,
        },
      ]);

      await streamStatusJob.execute();

      // TH：已改條件式 updateMany（已結束 session 不覆寫）
      expect(prisma.streamSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "s1", endedAt: null } })
      );
    });
  });

  describe("ChannelStatsSyncJob", () => {
    it("should sync stats and update daily aggregation", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        { id: "c1", channelName: "User", twitchChannelId: "t1" },
      ]);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(
        new Map([
          [
            "t1",
            {
              login: "User",
              isLive: true,
              viewerCount: 50,
              streamTitle: "Hi",
              currentGame: "IRL",
            },
          ],
        ])
      );

      // Mock findMany specifically for updateDailyStats to ensure it returns data.
      // updateDailyStats 按重疊秒數聚合，需要 startedAt/endedAt（今天 10:00–11:00）；
      // 昨天那次查詢會因為重疊為 0 而不寫入，所以只算今天一列。
      const todayStart = new Date();
      todayStart.setUTCHours(0, 0, 0, 0);
      const mockSessions = [
        {
          channelId: "c1",
          startedAt: new Date(todayStart.getTime() + 10 * 60 * 60 * 1000),
          endedAt: new Date(todayStart.getTime() + 11 * 60 * 60 * 1000),
          durationSeconds: 3600,
          avgViewers: 50,
          peakViewers: 100,
        },
      ];

      (prisma.streamSession.findMany as jest.Mock).mockImplementation(() => {
        console.log("Mock findMany called, returning:", mockSessions);
        return Promise.resolve(mockSessions);
      });

      (prisma.channelDailyStat.upsert as jest.Mock).mockResolvedValue({});

      await channelStatsSyncJob.execute();

      expect(prisma.streamSession.update).not.toHaveBeenCalled();
      expect(prisma.streamSession.findMany).toHaveBeenCalled();
      expect(prisma.$executeRaw).toHaveBeenCalled();
    });
  });
});
