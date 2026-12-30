import {
  getChannelStats,
  getFollowedChannels,
  recordConsent,
  refreshViewerChannelSummaryForViewer,
  resetSummarySyncThrottleForTests,
  syncSummaryStatsFromLifetime,
  warmViewerChannelsCache,
} from "../viewer.service";

jest.mock("../../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    // 寫入段包 interactive tx，mock 執行 callback（tx 即 prisma mock）
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const { prisma: mockPrisma } = jest.requireMock("../../../db/prisma") as { prisma: unknown };
      return fn(mockPrisma);
    }),

    viewer: {
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({ consentVersion: 1, privacyConsent: null }),
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ id: "viewer-1", twitchUserId: "tu-1", consentVersion: 2 }),
    },
    viewerPrivacyConsent: { update: jest.fn() },
    privacyAuditLog: { create: jest.fn() },
    viewerChannelDailyStat: {
      findMany: jest.fn(),
      // daily 加總改 groupBy + 獨立快取
      groupBy: jest.fn(),
    },
    viewerChannelSummary: {
      findMany: jest.fn(),
    },
    // 留言數改讀 aggs
    viewerChannelMessageDailyAgg: {
      findMany: jest.fn(),
    },
    viewerChannelLifetimeStats: {
      findMany: jest.fn(),
    },
    channel: {
      findUnique: jest.fn(),
    },
  },
}));

jest.mock("../../../utils/viewer-eligibility", () => ({
  lockViewerEligible: jest.fn().mockResolvedValue(true),
}));

jest.mock("../../../services/twitch-helix.service", () => ({
  twurpleHelixService: {
    getStreamsByUserIds: jest.fn(),
  },
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    getOrSetWithTags: jest.fn(async (_key: string, factory: () => Promise<unknown>) => factory()),
    delete: jest.fn(),
    invalidateTag: jest.fn().mockResolvedValue(0),
  },
  CacheTTL: {
    SHORT: 30,
    MEDIUM: 300,
  },
  getAdaptiveTTL: jest.fn(() => 300),
}));

jest.mock("../../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  },
}));

import { scopedTable } from "../../../../test-helpers/owner-scope";
import { prisma as prismaClient } from "../../../db/prisma";
import { twurpleHelixService } from "../../../services/twitch-helix.service";
import { cacheManager } from "../../../utils/cache-manager";
import { logger } from "../../../utils/logger";

type PrismaMock = {
  $queryRaw: jest.Mock;
  $executeRaw: jest.Mock;
  viewer: {
    update: jest.Mock;
    updateMany: jest.Mock;
    findUnique: jest.Mock;
    findUniqueOrThrow: jest.Mock;
  };
  viewerPrivacyConsent: { update: jest.Mock };
  privacyAuditLog: { create: jest.Mock };
  viewerChannelDailyStat: { findMany: jest.Mock; groupBy: jest.Mock };
  viewerChannelMessageDailyAgg: { findMany: jest.Mock };
  viewerChannelSummary: { findMany: jest.Mock };
  viewerChannelLifetimeStats: { findMany: jest.Mock };
  channel: { findUnique: jest.Mock };
};

const prisma = prismaClient as unknown as PrismaMock;

const twitch = twurpleHelixService as unknown as {
  getStreamsByUserIds: jest.Mock;
};

const cache = cacheManager as unknown as {
  getOrSetWithTags: jest.Mock;
  delete: jest.Mock;
  invalidateTag: jest.Mock;
};

const log = logger as unknown as {
  debug: jest.Mock;
  error: jest.Mock;
  warn: jest.Mock;
};

const flushAsync = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("viewer.service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetSummarySyncThrottleForTests();
    prisma["viewerChannelLifetimeStats"].findMany.mockResolvedValue([]);
    prisma.viewerChannelDailyStat.groupBy.mockResolvedValue([]);
    prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([]);
    cache.getOrSetWithTags.mockImplementation(
      async (_key: string, factory: () => Promise<unknown>) => factory()
    );
  });

  describe("recordConsent", () => {
    it("updates consent timestamp with default version", async () => {
      await recordConsent("viewer-1");

      // 條件式寫入：未達現行版（舊版、無時刻、過大版本）才寫入
      // 新同意時刻；匿名列不寫。
      expect(prisma.viewer.updateMany).toHaveBeenCalledWith({
        where: {
          id: "viewer-1",
          isAnonymized: false,
          OR: [{ consentedAt: null }, { consentVersion: null }, { consentVersion: { not: 2 } }],
        },
        data: {
          consentedAt: expect.any(Date),
          consentVersion: 2,
        },
      });
    });

    it("keeps the original consent timestamp when already on the current version", async () => {
      const consentedAt = new Date("2026-02-20T10:00:00.000Z");
      prisma.viewer.findUnique.mockResolvedValueOnce({
        consentVersion: 2,
        privacyConsent: { collectChatMessages: true },
      });
      prisma.viewer.findUniqueOrThrow.mockResolvedValueOnce({
        id: "viewer-1",
        twitchUserId: "tu-1",
        consentedAt,
        consentVersion: 2,
      });

      const result = await recordConsent("viewer-1");

      // 保留語意鎖在條件式寫入的 where：版本恰為現行版且已有
      // 時刻的列不命中，consentedAt 不被推進；設定列同步保留值。
      expect(prisma.viewer.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [{ consentedAt: null }, { consentVersion: null }, { consentVersion: { not: 2 } }],
          }),
        })
      );
      expect(result.consentedAt).toEqual(consentedAt);
      expect(prisma.viewerPrivacyConsent.update).toHaveBeenCalledWith({
        where: { viewerId: "viewer-1" },
        data: { consentVersion: "v2.0", consentGivenAt: consentedAt },
      });
      expect(prisma.privacyAuditLog.create).toHaveBeenCalled();
    });

    it("invalidates the chat viewer lookup sentinel after consent", async () => {
      await recordConsent("viewer-1");

      expect(cache.delete).toHaveBeenCalledWith("lookup:viewer:tu-1");
    });
  });

  describe("getChannelStats", () => {
    it("returns mapped stats and channel info with cache tags", async () => {
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue([
        {
          date: new Date("2026-01-10T00:00:00.000Z"),
          watchSeconds: 5400,
          messageCount: 12,
          emoteCount: 4,
        },
      ]);
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([
        { date: new Date("2026-01-10T00:00:00.000Z"), totalMessages: 12 },
      ]);
      prisma.channel.findUnique.mockResolvedValue({
        id: "c1",
        channelName: "alpha",
        isLive: true,
        streamer: {
          displayName: "Alpha",
          avatarUrl: "https://avatar",
        },
      });

      const result = await getChannelStats(
        "viewer-1",
        "c1",
        30,
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-01-31T00:00:00.000Z")
      );

      expect(cache.getOrSetWithTags).toHaveBeenCalledTimes(1);
      // 標題寫 with cache tags，補驗 tags 內容
      expect(cache.getOrSetWithTags.mock.calls[0][3]).toEqual([
        "viewer:viewer-1",
        "channel:c1",
        "viewer:stats",
      ]);
      // 日期填補：01-01 到 01-31 共 31 天
      expect(result.dailyStats).toHaveLength(31);
      // 有資料的那天應該正確
      const jan10 = result.dailyStats.find((d: { date: string }) => d.date === "2026-01-10");
      expect(jan10).toEqual({
        date: "2026-01-10",
        watchHours: 1.5,
        messageCount: 12,
        emoteCount: 4,
      });
      // 沒有資料的天數應該填 0
      const jan05 = result.dailyStats.find((d: { date: string }) => d.date === "2026-01-05");
      expect(jan05).toEqual({
        date: "2026-01-05",
        watchHours: 0,
        messageCount: 0,
        emoteCount: 0,
      });
      expect(result.timeRange).toEqual({
        startDate: "2026-01-01",
        endDate: "2026-01-31",
        days: 31, // 含首尾
      });
      expect(result.channel).toEqual({
        id: "c1",
        name: "alpha",
        displayName: "Alpha",
        avatarUrl: "https://avatar",
        isLive: true,
        totalWatchHours: 1.5,
        totalMessages: 12,
        lastWatched: "2026-01-10",
      });
    });

    // 同頻道同一天有他人的紀錄：兩張表各少了 viewerId 條件都會變成所有人合計
    it("counts only the requesting viewer's watch time and messages", async () => {
      const day = { channelId: "c1", date: new Date("2026-01-10T00:00:00.000Z") };
      prisma.viewerChannelDailyStat.findMany.mockImplementation(
        scopedTable([
          { ...day, viewerId: "viewer-1", watchSeconds: 3600, emoteCount: 2 },
          { ...day, viewerId: "viewer-2", watchSeconds: 36000, emoteCount: 90 },
        ]).findMany
      );
      prisma.viewerChannelMessageDailyAgg.findMany.mockImplementation(
        scopedTable([
          { ...day, viewerId: "viewer-1", totalMessages: 4 },
          { ...day, viewerId: "viewer-2", totalMessages: 900 },
        ]).findMany
      );
      prisma.channel.findUnique.mockResolvedValue(null);

      const result = await getChannelStats(
        "viewer-1",
        "c1",
        30,
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-01-31T00:00:00.000Z")
      );

      expect(result.summary).toMatchObject({
        totalWatchHours: 1,
        totalEmotes: 2,
        totalMessages: 4,
      });
    });

    it("messageCount comes from aggs, not daily_stats (AEQ #56 same source as message-stats)", async () => {
      // daily_stats 的 messageCount 與 aggs 不一致（修正過的日子）：
      // 同頁兩數必須同源，channel-stats 讀 aggs、不 fallback daily。
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue([
        {
          date: new Date("2026-01-10T00:00:00.000Z"),
          watchSeconds: 3600,
          messageCount: 999,
          emoteCount: 4,
        },
        {
          date: new Date("2026-01-11T00:00:00.000Z"),
          watchSeconds: 0,
          messageCount: 50,
          emoteCount: 0,
        },
      ]);
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([
        { date: new Date("2026-01-10T00:00:00.000Z"), totalMessages: 12 },
      ]);
      prisma.channel.findUnique.mockResolvedValue(null);

      const result = await getChannelStats(
        "viewer-1",
        "c1",
        30,
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-01-31T00:00:00.000Z")
      );

      expect(result.dailyStats.find((d) => d.date === "2026-01-10")?.messageCount).toBe(12);
      // 無 agg 列的日子不 fallback daily 的 50
      expect(result.dailyStats.find((d) => d.date === "2026-01-11")?.messageCount).toBe(0);
      expect(result.summary.totalMessages).toBe(12);
    });

    it("builds summary from raw watchSeconds, not the zero-padded rounded series", async () => {
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue([
        // 120 秒：逐日四捨五入成 0.0h，舊做法不計次
        {
          date: new Date("2026-01-05T00:00:00.000Z"),
          watchSeconds: 120,
          messageCount: 1,
          emoteCount: 0,
        },
        // 只有留言沒觀看：不算觀看日、不影響首末日
        {
          date: new Date("2026-01-07T00:00:00.000Z"),
          watchSeconds: 0,
          messageCount: 2,
          emoteCount: 1,
        },
        // 3 天各 1000 秒：逐日 0.3h 累加 0.9h，原始合計 3000s = 0.8h
        ...[10, 11, 12].map((d) => ({
          date: new Date(`2026-01-${d}T00:00:00.000Z`),
          watchSeconds: 1000,
          messageCount: 0,
          emoteCount: 2,
        })),
      ]);
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([
        { date: new Date("2026-01-05T00:00:00.000Z"), totalMessages: 1 },
        { date: new Date("2026-01-07T00:00:00.000Z"), totalMessages: 2 },
      ]);
      prisma.channel.findUnique.mockResolvedValue(null);

      const result = await getChannelStats(
        "viewer-1",
        "c1",
        30,
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-01-31T00:00:00.000Z")
      );

      expect(result.summary).toEqual({
        totalWatchHours: 0.9, // (120 + 3000) / 3600 = 0.866… -> 0.9
        totalMessages: 3,
        totalEmotes: 7,
        sessionCount: 4,
        averageWatchMinutesPerDay: Math.round(3120 / 60 / 31),
        firstWatchDate: "2026-01-05",
        lastWatchDate: "2026-01-12",
      });
    });

    it("summary uses raw seconds without per-day rounding drift", async () => {
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue(
        [10, 11, 12].map((d) => ({
          date: new Date(`2026-01-${d}T00:00:00.000Z`),
          watchSeconds: 1000,
          messageCount: 0,
          emoteCount: 0,
        }))
      );
      prisma.channel.findUnique.mockResolvedValue(null);

      const result = await getChannelStats(
        "viewer-1",
        "c1",
        30,
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-01-31T00:00:00.000Z")
      );

      // 逐日累加會是 0.3 * 3 = 0.9；原始 3000s = 0.83h -> 0.8
      expect(result.summary.totalWatchHours).toBe(0.8);
    });

    it("summary has empty first/last dates when there is no watch data", async () => {
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue([]);
      prisma.channel.findUnique.mockResolvedValue(null);

      const result = await getChannelStats("viewer-1", "c1", 7);

      expect(result.summary).toEqual({
        totalWatchHours: 0,
        totalMessages: 0,
        totalEmotes: 0,
        sessionCount: 0,
        averageWatchMinutesPerDay: 0,
        firstWatchDate: "",
        lastWatchDate: "",
      });
    });

    it("throws RangeError when custom range exceeds MAX_STATS_RANGE_DAYS", async () => {
      await expect(
        getChannelStats(
          "viewer-1",
          "c1",
          30,
          new Date("2025-01-01T00:00:00.000Z"),
          new Date("2026-01-02T00:00:00.000Z")
        )
      ).rejects.toThrow(RangeError);

      // 防線在 getOrSetWithTags 之前：超大結果不進快取、不查 DB
      expect(cache.getOrSetWithTags).not.toHaveBeenCalled();
      expect(prisma.viewerChannelDailyStat.findMany).not.toHaveBeenCalled();
      expect(prisma.channel.findUnique).not.toHaveBeenCalled();
    });

    it("accepts a custom range of exactly MAX_STATS_RANGE_DAYS", async () => {
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue([]);
      prisma.channel.findUnique.mockResolvedValue(null);

      const result = await getChannelStats(
        "viewer-1",
        "c1",
        30,
        new Date("2025-01-01T00:00:00.000Z"),
        new Date("2026-01-01T00:00:00.000Z")
      );

      expect(result.dailyStats).toHaveLength(366);
    });

    // 原 fallback 專測改寫——正式碼不再遷就缺 getOrSetWithTags 的
    // mock，保留滾動視窗剛好 7 點的迴歸斷言（全後端僅此處驗證）。
    it("rolling 7-day window yields exactly 7 daily points (BE)", async () => {
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue([]);
      prisma.channel.findUnique.mockResolvedValue(null);

      const result = await getChannelStats("viewer-2", "c2", 7);

      expect(cache.getOrSetWithTags).toHaveBeenCalledTimes(1);
      expect(result.channel).toBeNull();
      // 滾動視窗正規化後剛好 7 天，不再多出第一天 0。
      expect(result.dailyStats).toHaveLength(7);
      expect(result.timeRange.days).toBe(7);
      expect(result.dailyStats.every((d: { watchHours: number }) => d.watchHours === 0)).toBe(true);
    });

    it("uses different cache keys for different custom ranges (#14)", async () => {
      // 舊程式 cache key 只有天數：1/1–1/31 和 3/1–3/31 都是 31 天，會互串
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue([]);
      prisma.channel.findUnique.mockResolvedValue(null);

      await getChannelStats(
        "viewer-x",
        "c1",
        30,
        new Date("2026-01-01T00:00:00.000Z"),
        new Date("2026-01-31T00:00:00.000Z")
      );
      await getChannelStats(
        "viewer-x",
        "c1",
        30,
        new Date("2026-03-01T00:00:00.000Z"),
        new Date("2026-03-31T00:00:00.000Z")
      );

      const keys = (cache.getOrSetWithTags as jest.Mock).mock.calls.map((c) => c[0]);
      expect(keys).toContain("viewer:viewer-x:channel:c1:stats:custom:2026-01-01:2026-01-31");
      expect(keys).toContain("viewer:viewer-x:channel:c1:stats:custom:2026-03-01:2026-03-31");
    });

    it("normalizes ISO timestamps with a time part to the same key and query (#14)", async () => {
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue([]);
      prisma.channel.findUnique.mockResolvedValue(null);

      await getChannelStats(
        "viewer-x",
        "c1",
        30,
        new Date("2026-01-01T12:00:00.000Z"),
        new Date("2026-01-31T12:00:00.000Z")
      );

      const key = (cache.getOrSetWithTags as jest.Mock).mock.calls[0][0];
      expect(key).toBe("viewer:viewer-x:channel:c1:stats:custom:2026-01-01:2026-01-31");
      // 查詢的日期範圍也必須是午夜對齊，否則同 key 不同查詢結果
      expect(prisma.viewerChannelDailyStat.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            date: {
              gte: new Date("2026-01-01T00:00:00.000Z"),
              lte: new Date("2026-01-31T00:00:00.000Z"),
            },
          }),
        })
      );
    });

    it("computes the default start correctly when only endDate is given (#14)", async () => {
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue([]);
      prisma.channel.findUnique.mockResolvedValue(null);

      // 只給 endDate：舊程式取「今天的」年/月 + endDate 的日，跨月會算錯
      await getChannelStats("viewer-x", "c1", 30, undefined, new Date("2026-03-15T00:00:00.000Z"));

      const key = (cache.getOrSetWithTags as jest.Mock).mock.calls[0][0];
      expect(key).toBe("viewer:viewer-x:channel:c1:stats:custom:2026-02-13:2026-03-15");
      expect(prisma.viewerChannelDailyStat.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            date: {
              gte: new Date("2026-02-13T00:00:00.000Z"),
              lte: new Date("2026-03-15T00:00:00.000Z"),
            },
          }),
        })
      );
    });

    // 頻道不存在時不寫快取與 tag（controller 回 404）。
    it("does not cache results for a non-existent channel", async () => {
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue([]);
      prisma.channel.findUnique.mockResolvedValue(null);

      const result = await getChannelStats("viewer-x", "missing", 7);

      expect(result.channel).toBeNull();
      const options = (cache.getOrSetWithTags as jest.Mock).mock.calls[0][4] as {
        shouldCache: (value: unknown) => boolean;
      };
      expect(options.shouldCache(result)).toBe(false);
      expect(options.shouldCache({ ...result, channel: { id: "c1" } })).toBe(true);
    });

    it("keeps the days-based cache key for the default rolling window (#14)", async () => {
      prisma.viewerChannelDailyStat.findMany.mockResolvedValue([]);
      prisma.channel.findUnique.mockResolvedValue(null);

      await getChannelStats("viewer-x", "c1", 30);

      const key = (cache.getOrSetWithTags as jest.Mock).mock.calls[0][0];
      expect(key).toBe("viewer:viewer-x:channel:c1:stats:30d");
    });
  });

  describe("getFollowedChannels", () => {
    it("liveOnly 只回直播中頻道且維持排序", async () => {
      const row = (channelId: string, isLive: boolean, messageCount: number) => ({
        viewerId: "viewer-live-only",
        channelId,
        twitchChannelId: null,
        channelName: channelId,
        displayName: channelId,
        avatarUrl: "a",
        category: "A",
        isLive,
        viewerCount: 1,
        streamStartedAt: isLive ? new Date("2026-02-05T01:00:00.000Z") : null,
        lastWatched: new Date("2026-02-04T00:00:00.000Z"),
        totalWatchMin: 10,
        messageCount,
        isExternal: false,
        followedAt: new Date("2026-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-02-05T01:00:00.000Z"),
      });
      prisma.$queryRaw.mockResolvedValue([
        row("offline-high", false, 999),
        row("live-low", true, 1),
        row("live-high", true, 50),
      ]);

      const result = await getFollowedChannels("viewer-live-only", { liveOnly: true });

      expect(result.map((ch) => ch.id)).toEqual(["live-high", "live-low"]);
      expect(result.every((ch) => ch.isLive)).toBe(true);
    });

    // 清單快取（180 秒）仍是下播前的值，直播快照已不含該頻道：
    // 整份清單要回離線，liveOnly 輪詢也不可再把它當直播中送回前端。
    it("外部頻道下播後不受清單快取舊值影響，整份回離線且 liveOnly 不回", async () => {
      const cachedList = ["ext-ended", "ext-live"].map((channelId) => ({
        id: channelId,
        channelName: channelId,
        displayName: channelId,
        avatarUrl: "a",
        category: "Old Game",
        isLive: true,
        viewerCount: 50,
        streamStartedAt: "2026-02-05T01:00:00.000Z",
        followedAt: null,
        tags: [],
        lastWatched: null,
        totalWatchMinutes: 10,
        messageCount: 1,
        isExternal: true,
      }));
      const snapshot = [
        {
          channelId: "ext-live",
          viewerCount: 70,
          streamStartedAt: "2026-02-05T01:00:00.000Z",
          category: "New Game",
        },
      ];
      cache.getOrSetWithTags.mockImplementation(async (key: string) =>
        key === "channels:live_snapshot" ? snapshot : cachedList
      );

      const all = await getFollowedChannels("viewer-external");
      expect(all.find((ch) => ch.id === "ext-ended")).toMatchObject({
        isLive: false,
        viewerCount: 0,
        streamStartedAt: null,
      });
      expect(all.find((ch) => ch.id === "ext-live")).toMatchObject({
        isLive: true,
        viewerCount: 70,
        category: "New Game",
      });

      const liveOnly = await getFollowedChannels("viewer-external", { liveOnly: true });
      expect(liveOnly.map((ch) => ch.id)).toEqual(["ext-live"]);
    });

    it("sorts live and offline channels using all ranking tie-breakers", async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          viewerId: "viewer-sort",
          channelId: "live-msg-high",
          twitchChannelId: null,
          channelName: "c1",
          displayName: "c1",
          avatarUrl: "a1",
          category: "A",
          isLive: true,
          viewerCount: 1,
          streamStartedAt: new Date("2026-02-05T01:00:00.000Z"),
          lastWatched: new Date("2026-02-04T00:00:00.000Z"),
          totalWatchMin: 10,
          messageCount: 30,
          isExternal: false,
          followedAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-05T01:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort",
          channelId: "live-start-newer",
          twitchChannelId: null,
          channelName: "c2",
          displayName: "c2",
          avatarUrl: "a2",
          category: "A",
          isLive: true,
          viewerCount: 1,
          streamStartedAt: new Date("2026-02-05T02:00:00.000Z"),
          lastWatched: new Date("2026-02-04T00:00:00.000Z"),
          totalWatchMin: 10,
          messageCount: 20,
          isExternal: false,
          followedAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-05T01:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort",
          channelId: "live-start-older",
          twitchChannelId: null,
          channelName: "c3",
          displayName: "c3",
          avatarUrl: "a3",
          category: "A",
          isLive: true,
          viewerCount: 1,
          streamStartedAt: new Date("2026-02-05T01:00:00.000Z"),
          lastWatched: new Date("2026-02-04T00:00:00.000Z"),
          totalWatchMin: 10,
          messageCount: 20,
          isExternal: false,
          followedAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-05T01:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort",
          channelId: "offline-last-new",
          twitchChannelId: null,
          channelName: "c4",
          displayName: "c4",
          avatarUrl: "a4",
          category: "A",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: new Date("2026-02-05T03:00:00.000Z"),
          totalWatchMin: 10,
          messageCount: 0,
          isExternal: false,
          followedAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-05T01:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort",
          channelId: "offline-last-old",
          twitchChannelId: null,
          channelName: "c5",
          displayName: "c5",
          avatarUrl: "a5",
          category: "A",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: new Date("2026-02-01T03:00:00.000Z"),
          totalWatchMin: 10,
          messageCount: 0,
          isExternal: false,
          followedAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-05T01:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort",
          channelId: "offline-no-last-follow-new",
          twitchChannelId: null,
          channelName: "c6",
          displayName: "z-name",
          avatarUrl: "a6",
          category: "A",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 10,
          messageCount: 0,
          isExternal: false,
          followedAt: new Date("2026-01-02T00:00:00.000Z"),
          updatedAt: new Date("2026-02-05T01:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort",
          channelId: "offline-no-last-follow-old",
          twitchChannelId: null,
          channelName: "c7",
          displayName: "a-name",
          avatarUrl: "a7",
          category: "A",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 10,
          messageCount: 0,
          isExternal: false,
          followedAt: new Date("2026-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-05T01:00:00.000Z"),
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-sort");
      await flushAsync();

      expect(result.map((c) => c.id)).toEqual([
        "live-msg-high",
        "live-start-newer",
        "live-start-older",
        "offline-last-new",
        "offline-last-old",
        "offline-no-last-follow-new",
        "offline-no-last-follow-old",
      ]);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
    });

    // 請求路徑不再打 Helix 校正，直播狀態直接採用 channels 表 COALESCE 結果
    it("uses summary rows live status without calling Helix", async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          viewerId: "viewer-1",
          channelId: "c-live",
          twitchChannelId: "tw-live",
          channelName: "live",
          displayName: "Live",
          avatarUrl: "a",
          category: "Gaming",
          isLive: true,
          viewerCount: 99,
          streamStartedAt: new Date("2026-02-01T01:00:00.000Z"),
          lastWatched: new Date("2026-02-01T00:00:00.000Z"),
          totalWatchMin: 50,
          messageCount: 10,
          isExternal: false,
          followedAt: new Date("2025-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-01T01:00:00.000Z"),
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-1");
      await Promise.resolve();

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        id: "c-live",
        isLive: true,
        viewerCount: 99,
        category: "Gaming",
      });
      expect(twitch.getStreamsByUserIds).not.toHaveBeenCalled();
      // 僅背景 summary stats sync 一次寫入，無直播快照改寫
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
    });

    it("does not rewrite summary live snapshots on the request path", async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          viewerId: "viewer-1",
          channelId: "c1",
          twitchChannelId: "tw1",
          channelName: "chan1",
          displayName: "Chan1",
          avatarUrl: "a",
          category: "Old",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: new Date("2026-02-02T00:00:00.000Z"),
          totalWatchMin: 5,
          messageCount: 1,
          isExternal: false,
          followedAt: new Date("2025-01-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-02T01:00:00.000Z"),
        },
      ]);
      // 即使 Helix 會回傳開台，也不應在請求路徑被呼叫或改寫 summary
      twitch.getStreamsByUserIds.mockResolvedValue([
        {
          userId: "tw1",
          viewerCount: 123,
          startedAt: new Date("2026-02-03T05:00:00.000Z"),
          gameName: "Valorant",
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-1");
      await Promise.resolve();

      expect(result[0]).toMatchObject({
        id: "c1",
        isLive: false,
        viewerCount: 0,
        category: "Old",
      });
      expect(twitch.getStreamsByUserIds).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
    });

    it("falls back to source query and persists summary when summary rows are empty", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: "c2",
          channelName: "source-channel",
          isLive: true,
          hasActiveSession: 0,
          currentViewerCount: 456,
          currentStreamStartedAt: new Date("2026-02-01T02:00:00.000Z"),
          currentGameName: "Chess",
          source: "external",
          displayName: null,
          avatarUrl: null,
          totalWatchTimeMinutes: 40,
          totalMessages: null,
          lastWatchedAt: null,
          followedAt: new Date("2025-01-02T00:00:00.000Z"),
        },
      ]);
      prisma.viewerChannelSummary.findMany.mockResolvedValue([]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-2");

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        id: "c2",
        displayName: "source-channel",
        isExternal: true,
        messageCount: 0,
      });
      expect(prisma.viewerChannelSummary.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { viewerId: "viewer-2" } })
      );
      expect(prisma.$executeRaw).toHaveBeenCalled();
    });

    it("logs and rethrows on source query failure", async () => {
      prisma.$queryRaw
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(new Error("source query failed"));

      await expect(getFollowedChannels("viewer-err")).rejects.toThrow("source query failed");
      expect(log.error).toHaveBeenCalledWith(
        "ViewerService",
        "取得追蹤頻道列表失敗",
        expect.any(Error)
      );
    });

    it("falls back when summary table is not ready (42P01) and persists deletes/inserts/updates", async () => {
      // Prisma 7 raw query 真實形狀：P2010 + SQLSTATE 在
      // meta.driverAdapterError.cause.originalCode
      const notReady = Object.assign(
        new Error('relation "viewer_channel_summary" does not exist'),
        {
          code: "P2010",
          meta: {
            driverAdapterError: { cause: { originalCode: "42P01", kind: "TableDoesNotExist" } },
          },
        }
      );
      prisma.$queryRaw.mockRejectedValueOnce(notReady).mockResolvedValueOnce([
        {
          id: "same",
          channelName: "same-name",
          isLive: false,
          hasActiveSession: 0,
          currentViewerCount: 10,
          currentStreamStartedAt: null,
          currentGameName: null,
          source: "internal",
          displayName: "same-display",
          avatarUrl: "same-avatar",
          totalWatchTimeMinutes: 5,
          totalMessages: 2,
          lastWatchedAt: new Date("2026-02-01T00:00:00.000Z"),
          followedAt: new Date("2026-01-01T00:00:00.000Z"),
        },
        {
          id: "upd",
          channelName: "upd-name",
          isLive: true,
          hasActiveSession: 0,
          currentViewerCount: 20,
          currentStreamStartedAt: new Date("2026-02-03T00:00:00.000Z"),
          currentGameName: "Chess",
          source: "external",
          displayName: "upd-display",
          avatarUrl: "upd-avatar",
          totalWatchTimeMinutes: 50,
          totalMessages: 99,
          lastWatchedAt: new Date("2026-02-03T00:00:00.000Z"),
          followedAt: null,
        },
        {
          id: "ins",
          channelName: "ins-name",
          isLive: false,
          hasActiveSession: 1,
          currentViewerCount: 30,
          currentStreamStartedAt: null,
          currentGameName: "Shooter",
          source: "internal",
          displayName: null,
          avatarUrl: null,
          totalWatchTimeMinutes: 20,
          totalMessages: 7,
          lastWatchedAt: null,
          followedAt: null,
        },
      ]);
      prisma.viewerChannelSummary.findMany.mockResolvedValue([
        {
          channelId: "same",
          channelName: "same-name",
          displayName: "same-display",
          avatarUrl: "same-avatar",
          category: "Just Chatting",
          isLive: false,
          viewerCount: 10,
          streamStartedAt: null,
          lastWatched: new Date("2026-02-01T00:00:00.000Z"),
          totalWatchMin: 5,
          messageCount: 2,
          isExternal: false,
          followedAt: new Date("2026-01-01T00:00:00.000Z"),
        },
        {
          channelId: "upd",
          channelName: "upd-name",
          displayName: "upd-display",
          avatarUrl: "upd-avatar",
          category: "Old",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: null,
        },
        {
          channelId: "del",
          channelName: "del-name",
          displayName: "del-display",
          avatarUrl: "del-avatar",
          category: "Old",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: null,
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-persist");

      expect(result).toHaveLength(3);
      expect(log.debug).toHaveBeenCalledWith(
        "ViewerService",
        "viewer_channel_summary 尚未就緒，改用來源查詢回退",
        expect.any(Error)
      );
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(4);
    });

    it("falls back when summary column is not ready (42703)", async () => {
      const notReady = Object.assign(new Error('column "totalWatchMin" does not exist'), {
        code: "P2010",
        meta: {
          driverAdapterError: { cause: { originalCode: "42703", kind: "ColumnNotFound" } },
        },
      });
      prisma.$queryRaw.mockRejectedValueOnce(notReady).mockResolvedValueOnce([]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-not-ready-column");

      expect(result).toEqual([]);
      expect(log.debug).toHaveBeenCalledWith(
        "ViewerService",
        "viewer_channel_summary 尚未就緒，改用來源查詢回退",
        notReady
      );
    });

    it("does not fall back to rebuild on summary query connection failure", async () => {
      const unreachable = Object.assign(new Error("Can't reach database server"), {
        code: "P2010",
        meta: { driverAdapterError: { cause: { kind: "DatabaseNotReachable" } } },
      });
      prisma.$queryRaw.mockRejectedValueOnce(unreachable);

      await expect(getFollowedChannels("viewer-db-down")).rejects.toBe(unreachable);
      // 只打了摘要查詢一次，沒有跑更重的來源重建
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(log.debug).not.toHaveBeenCalledWith(
        "ViewerService",
        "viewer_channel_summary 尚未就緒，改用來源查詢回退",
        expect.anything()
      );
      expect(log.error).toHaveBeenCalledWith("ViewerService", "取得追蹤頻道列表失敗", unreachable);
    });

    it("does not fall back when daily aggregate fails before summary query", async () => {
      const unreachable = Object.assign(new Error("Can't reach database server"), {
        code: "P1001",
      });
      prisma.viewerChannelDailyStat.groupBy.mockRejectedValueOnce(unreachable);

      await expect(getFollowedChannels("viewer-daily-down")).rejects.toBe(unreachable);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(log.error).toHaveBeenCalledWith("ViewerService", "取得追蹤頻道列表失敗", unreachable);
    });

    it("does not fall back on unknown summary query errors", async () => {
      const unknown = new Error("no summary table");
      prisma.$queryRaw.mockRejectedValueOnce(unknown);

      await expect(getFollowedChannels("viewer-unknown-err")).rejects.toBe(unknown);
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(log.debug).not.toHaveBeenCalledWith(
        "ViewerService",
        "viewer_channel_summary 尚未就緒，改用來源查詢回退",
        expect.anything()
      );
    });

    it("applies deep sort tie-breakers for live and offline channels", async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          viewerId: "viewer-sort-deep",
          channelId: "live-follow-new",
          twitchChannelId: null,
          channelName: "lfn",
          displayName: "SameLive",
          avatarUrl: "a1",
          category: null,
          isLive: true,
          viewerCount: 10,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: new Date("2026-02-03T00:00:00.000Z"),
          updatedAt: new Date("2026-02-03T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort-deep",
          channelId: "live-follow-old",
          twitchChannelId: null,
          channelName: "lfo",
          displayName: "SameLive",
          avatarUrl: "a2",
          category: null,
          isLive: true,
          viewerCount: 10,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: new Date("2026-02-02T00:00:00.000Z"),
          updatedAt: new Date("2026-02-03T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort-deep",
          channelId: "live-id-a",
          twitchChannelId: null,
          channelName: "lia",
          displayName: "SameLive",
          avatarUrl: "a3",
          category: null,
          isLive: true,
          viewerCount: 10,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: new Date("2026-02-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-03T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort-deep",
          channelId: "live-id-b",
          twitchChannelId: null,
          channelName: "lib",
          displayName: "SameLive",
          avatarUrl: "a4",
          category: null,
          isLive: true,
          viewerCount: 10,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: new Date("2026-02-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-03T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort-deep",
          channelId: "off-last",
          twitchChannelId: null,
          channelName: "ol",
          displayName: "OffHasLast",
          avatarUrl: "a5",
          category: null,
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: new Date("2026-02-10T00:00:00.000Z"),
          totalWatchMin: 1,
          messageCount: 0,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-03T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort-deep",
          channelId: "off-no-last-a",
          twitchChannelId: null,
          channelName: "onla",
          displayName: "A-off",
          avatarUrl: "a6",
          category: null,
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 0,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-03T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-sort-deep",
          channelId: "off-no-last-b",
          twitchChannelId: null,
          channelName: "onlb",
          displayName: "A-off",
          avatarUrl: "a7",
          category: null,
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 0,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-03T00:00:00.000Z"),
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-sort-deep");
      await flushAsync();

      expect(result.map((channel) => channel.id)).toEqual([
        "live-follow-new",
        "live-follow-old",
        "live-id-a",
        "live-id-b",
        "off-last",
        "off-no-last-a",
        "off-no-last-b",
      ]);
      expect(result[0]!.category).toBe("Uncategorized");
    });

    it("maps mixed Twitch IDs from summary rows without Helix or snapshot writes", async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          viewerId: "viewer-mixed-live",
          channelId: "c-live",
          twitchChannelId: "tw-live",
          channelName: "live",
          displayName: "Live",
          avatarUrl: "a",
          category: "",
          isLive: true,
          viewerCount: 100,
          streamStartedAt: new Date("2026-02-01T01:00:00.000Z"),
          lastWatched: null,
          totalWatchMin: 2,
          messageCount: 1,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-01T01:00:00.000Z"),
        },
        {
          viewerId: "viewer-mixed-live",
          channelId: "c-local",
          twitchChannelId: null,
          channelName: "local",
          displayName: "Local",
          avatarUrl: "a2",
          category: null,
          isLive: false,
          viewerCount: null,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 2,
          messageCount: 1,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-01T01:00:00.000Z"),
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-mixed-live");
      await flushAsync();

      expect(twitch.getStreamsByUserIds).not.toHaveBeenCalled();
      expect(result).toHaveLength(2);
      expect(result.find((channel) => channel.id === "c-live")).toMatchObject({
        isLive: true,
        viewerCount: 100,
      });
      expect(result.find((channel) => channel.id === "c-live")?.category).toBe("Uncategorized");
      expect(result.find((channel) => channel.id === "c-local")?.isLive).toBe(false);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
    });

    it("sorts by displayName when followedAt values are tied", async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          viewerId: "viewer-display-tie",
          channelId: "live-z",
          twitchChannelId: null,
          channelName: "lz",
          displayName: "Z-live",
          avatarUrl: "a1",
          category: "A",
          isLive: true,
          viewerCount: 10,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 5,
          isExternal: false,
          followedAt: new Date("2026-02-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-01T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-display-tie",
          channelId: "live-a",
          twitchChannelId: null,
          channelName: "la",
          displayName: "A-live",
          avatarUrl: "a2",
          category: "A",
          isLive: true,
          viewerCount: 10,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 5,
          isExternal: false,
          followedAt: new Date("2026-02-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-01T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-display-tie",
          channelId: "off-z",
          twitchChannelId: null,
          channelName: "oz",
          displayName: "Z-off",
          avatarUrl: "a3",
          category: "A",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 0,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-01T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-display-tie",
          channelId: "off-a",
          twitchChannelId: null,
          channelName: "oa",
          displayName: "A-off",
          avatarUrl: "a4",
          category: "A",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 0,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-01T00:00:00.000Z"),
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-display-tie");
      await flushAsync();

      expect(result.map((channel) => channel.id)).toEqual(["live-a", "live-z", "off-a", "off-z"]);
    });

    it("sorts live channels by followedAt when stream start is tied", async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          viewerId: "viewer-live-followed",
          channelId: "live-new-follow",
          twitchChannelId: null,
          channelName: "lnf",
          displayName: "Same",
          avatarUrl: "a1",
          category: "A",
          isLive: true,
          viewerCount: 1,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: new Date("2026-02-02T00:00:00.000Z"),
          updatedAt: new Date("2026-02-02T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-live-followed",
          channelId: "live-old-follow",
          twitchChannelId: null,
          channelName: "lof",
          displayName: "Same",
          avatarUrl: "a2",
          category: "A",
          isLive: true,
          viewerCount: 1,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: new Date("2026-02-01T00:00:00.000Z"),
          updatedAt: new Date("2026-02-02T00:00:00.000Z"),
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-live-followed");
      await flushAsync();

      expect(result.map((channel) => channel.id)).toEqual(["live-new-follow", "live-old-follow"]);
    });

    it("handles live followedAt tie-breaker when one side is missing followedAt", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          viewerId: "viewer-live-null-followed-a",
          channelId: "live-followed",
          twitchChannelId: null,
          channelName: "lf",
          displayName: "Same",
          avatarUrl: "a1",
          category: "A",
          isLive: true,
          viewerCount: 1,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: new Date("2026-02-02T00:00:00.000Z"),
          updatedAt: new Date("2026-02-02T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-live-null-followed-a",
          channelId: "live-no-followed",
          twitchChannelId: null,
          channelName: "lnf",
          displayName: "Same",
          avatarUrl: "a2",
          category: "A",
          isLive: true,
          viewerCount: 1,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-02T00:00:00.000Z"),
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          viewerId: "viewer-live-null-followed-b",
          channelId: "live-no-followed",
          twitchChannelId: null,
          channelName: "lnf",
          displayName: "Same",
          avatarUrl: "a2",
          category: "A",
          isLive: true,
          viewerCount: 1,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-02T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-live-null-followed-b",
          channelId: "live-followed",
          twitchChannelId: null,
          channelName: "lf",
          displayName: "Same",
          avatarUrl: "a1",
          category: "A",
          isLive: true,
          viewerCount: 1,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 1,
          isExternal: false,
          followedAt: new Date("2026-02-02T00:00:00.000Z"),
          updatedAt: new Date("2026-02-02T00:00:00.000Z"),
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(1);

      const resultA = await getFollowedChannels("viewer-live-null-followed-a");
      const resultB = await getFollowedChannels("viewer-live-null-followed-b");

      expect(resultA.map((channel) => channel.id)).toEqual(["live-followed", "live-no-followed"]);
      expect(resultB.map((channel) => channel.id)).toEqual(["live-followed", "live-no-followed"]);
    });

    it("sorts offline channels with lastWatched before null lastWatched", async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          viewerId: "viewer-offline-last",
          channelId: "off-null-last",
          twitchChannelId: null,
          channelName: "onl",
          displayName: "off-null-last",
          avatarUrl: "a1",
          category: "A",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 0,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-02T00:00:00.000Z"),
        },
        {
          viewerId: "viewer-offline-last",
          channelId: "off-has-last",
          twitchChannelId: null,
          channelName: "ohl",
          displayName: "off-has-last",
          avatarUrl: "a2",
          category: "A",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: new Date("2026-02-03T00:00:00.000Z"),
          totalWatchMin: 1,
          messageCount: 0,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-02T00:00:00.000Z"),
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-offline-last");
      await flushAsync();

      expect(result.map((channel) => channel.id)).toEqual(["off-has-last", "off-null-last"]);
    });

    it("swallows persist summary write failures and still returns computed channels", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: "persist-only",
          channelName: "persist-only",
          isLive: false,
          hasActiveSession: 0,
          currentViewerCount: 1,
          currentStreamStartedAt: null,
          currentGameName: null,
          source: "internal",
          displayName: "persist-only",
          avatarUrl: "avatar",
          totalWatchTimeMinutes: 10,
          totalMessages: 1,
          lastWatchedAt: null,
          followedAt: null,
        },
      ]);
      prisma.viewerChannelSummary.findMany.mockRejectedValueOnce(new Error("persist unavailable"));

      const result = await getFollowedChannels("viewer-persist-error");

      expect(result).toHaveLength(1);
      expect(log.warn).toHaveBeenCalledWith(
        "ViewerService",
        "寫入 viewer_channel_summary 失敗",
        expect.any(Error)
      );
    });

    it("persists insert/update rows with false flags and invalid existing dates", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: "upd-false",
          channelName: "upd-false",
          isLive: false,
          hasActiveSession: 0,
          currentViewerCount: 10,
          currentStreamStartedAt: null,
          currentGameName: "Puzzle",
          source: "internal",
          displayName: "upd-false",
          avatarUrl: "upd-avatar",
          totalWatchTimeMinutes: 5,
          totalMessages: 1,
          lastWatchedAt: null,
          followedAt: null,
        },
        {
          id: "ins-false",
          channelName: "ins-false",
          isLive: false,
          hasActiveSession: 0,
          currentViewerCount: null,
          currentStreamStartedAt: null,
          currentGameName: null,
          source: "internal",
          displayName: "ins-false",
          avatarUrl: "ins-avatar",
          totalWatchTimeMinutes: null,
          totalMessages: 0,
          lastWatchedAt: null,
          followedAt: null,
        },
      ]);
      prisma.viewerChannelSummary.findMany.mockResolvedValue([
        {
          channelId: "upd-false",
          channelName: "upd-false",
          displayName: "upd-false",
          avatarUrl: "upd-avatar",
          category: "Old",
          isLive: true,
          viewerCount: 999,
          streamStartedAt: "not-a-date",
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 99,
          isExternal: true,
          followedAt: null,
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(1);

      const result = await getFollowedChannels("viewer-persist-false");

      expect(result).toHaveLength(2);
      expect(result.find((channel) => channel.id === "ins-false")?.viewerCount).toBeNull();
      expect(result.find((channel) => channel.id === "ins-false")?.totalWatchMinutes).toBe(0);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(3);
    });

    it("normalizes invalid existing summary dates without forcing writes", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: "same-invalid-date",
          channelName: "same-invalid-date",
          isLive: false,
          hasActiveSession: 0,
          currentViewerCount: 0,
          currentStreamStartedAt: null,
          currentGameName: "Just Chatting",
          source: "internal",
          displayName: "same-invalid-date",
          avatarUrl: "same-avatar",
          totalWatchTimeMinutes: 4,
          totalMessages: 2,
          lastWatchedAt: null,
          followedAt: null,
        },
      ]);
      prisma.viewerChannelSummary.findMany.mockResolvedValue([
        {
          channelId: "same-invalid-date",
          channelName: "same-invalid-date",
          displayName: "same-invalid-date",
          avatarUrl: "same-avatar",
          category: "Just Chatting",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          // 壞日期改放仍參與 diff 的 lastWatched
          // （streamStartedAt 已停維護，放那裡什麼都測不到）
          lastWatched: "invalid-date",
          totalWatchMin: 4,
          messageCount: 2,
          isExternal: false,
          followedAt: null,
        },
      ]);

      prisma["viewerChannelLifetimeStats"].findMany.mockResolvedValue([
        { channelId: "same-invalid-date", totalMessages: 2 },
      ]);
      const result = await getFollowedChannels("viewer-invalid-date");

      expect(result).toHaveLength(1);
      // 只允許 advisory lock，無寫入
      expect(
        prisma.$executeRaw.mock.calls.every(([q]: [{ strings: readonly string[] }]) =>
          q.strings.join(" ").includes("pg_advisory_xact_lock")
        )
      ).toBe(true);
    });
  });

  describe("summary sync utilities", () => {
    it("syncSummaryStatsFromLifetime swallows errors", async () => {
      prisma.$executeRaw.mockRejectedValueOnce(new Error("write error"));

      await expect(syncSummaryStatsFromLifetime("viewer-1")).resolves.toBeUndefined();
      // 降級改 warn 可見，不再只記 debug
      expect(log.warn).toHaveBeenCalledWith(
        "ViewerService",
        "從 lifetime_stats 同步摘要統計失敗（降級顯示舊摘要）",
        expect.any(Error)
      );
    });

    it("syncSummaryStatsFromLifetime only updates changed rows", async () => {
      prisma.$executeRaw.mockResolvedValueOnce(1);

      await syncSummaryStatsFromLifetime("viewer-1");

      const sqlArg = prisma.$executeRaw.mock.calls[2][0];
      const queryText = sqlArg.strings.join(" ");
      expect(queryText).toContain('"messageCount" IS DISTINCT FROM COALESCE(');
      expect(queryText).toContain('OR "totalWatchMin" IS DISTINCT FROM GREATEST(');
    });

    it("syncSummaryStatsFromLifetime no longer sums daily_stats history", async () => {
      prisma.$executeRaw.mockResolvedValueOnce(1);

      await syncSummaryStatsFromLifetime("viewer-1");

      const queryText: string = prisma.$executeRaw.mock.calls[2][0].strings.join(" ");
      expect(queryText).not.toContain("viewer_channel_daily_stats");
      expect(queryText).not.toContain("SUM(");
      expect(queryText).toContain('"totalWatchMin" = GREATEST(');
      expect(queryText).toContain('l."totalWatchTimeMinutes"');
    });

    it("fetchSummaryRows still merges daily_stats via GREATEST", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.$queryRaw.mockResolvedValueOnce([]);
      prisma.viewerChannelSummary.findMany.mockResolvedValue([]);
      prisma.$executeRaw.mockResolvedValue(0);

      await getFollowedChannels("viewer-dz-merge");

      // daily 加總改走 groupBy 獨立快取，清單 SQL 不再嵌全歷史 SUM，
      // 但 GREATEST 合併語意不變
      expect(prisma.viewerChannelDailyStat.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          by: ["channelId"],
          where: { viewerId: "viewer-dz-merge", watchSeconds: { gt: 0 } },
        })
      );
      const summarySql: string = prisma.$queryRaw.mock.calls[0][0].strings.join(" ");
      expect(summarySql).not.toContain("SUM(");
      expect(summarySql).toMatch(/GREATEST\([\s\S]*"dailyWatchMin"[\s\S]*vcs\."totalWatchMin"/);
    });

    // daily 加總快取只掛 viewer tag，
    // VIEWER_CHANNELS 被直播狀態變動清掉時不重跑全歷史加總
    it("daily watch aggregate cache is tagged only with viewer", async () => {
      prisma.viewerChannelDailyStat.groupBy.mockResolvedValue([
        {
          channelId: "wb-ch",
          _sum: { watchSeconds: 3661 },
          _max: { date: new Date("2026-02-01T00:00:00.000Z") },
        },
      ]);
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          viewerId: "viewer-wb",
          channelId: "wb-ch",
          twitchChannelId: "tw-wb",
          channelName: "wb-ch",
          displayName: "WB",
          avatarUrl: "avatar",
          category: null,
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 61,
          messageCount: 0,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date(),
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(0);

      await getFollowedChannels("viewer-wb");

      const cacheCalls = (cache.getOrSetWithTags as jest.Mock).mock.calls;
      const aggregateCall = cacheCalls.find((c) => c[0] === "viewer:viewer-wb:daily_watch");
      expect(aggregateCall).toBeDefined();
      expect(aggregateCall[3]).toEqual(["viewer:viewer-wb"]);
      expect(aggregateCall[3]).not.toContain("viewer:channels");
      // 加總以 VALUES 餵回清單查詢：3661 秒 FLOOR 為 61 分鐘
      const summaryQuery = prisma.$queryRaw.mock.calls[0][0];
      expect(summaryQuery.strings.join(" ")).toContain("daily_watch(");
      expect(summaryQuery.values).toContain("wb-ch");
      expect(summaryQuery.values).toContain(61);
      expect(summaryQuery.values).toContain("2026-02-01T00:00:00.000Z");
    });

    // 已有 summary 的觀眾新觀看/留言頻道只在來源表，
    // 讀取查詢須聯集 lifetime/daily/follows 補齊，不能只讀 summary。
    it("fetchSummaryRows unions source channels missing from summary", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          viewerId: "viewer-vc",
          channelId: "vc-new",
          twitchChannelId: "tw-vc",
          channelName: "vc-new",
          displayName: "VC New",
          avatarUrl: "",
          category: null,
          isLive: true,
          viewerCount: 3,
          streamStartedAt: null,
          lastWatched: new Date("2026-02-05T00:00:00.000Z"),
          totalWatchMin: 1,
          messageCount: 2,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date("2026-02-05T00:00:00.000Z"),
        },
      ]);
      prisma.$executeRaw.mockResolvedValue(0);

      const result = await getFollowedChannels("viewer-vc");

      expect(result.map((c) => c.id)).toEqual(["vc-new"]);
      expect(result[0]!.avatarUrl).toContain("ui-avatars.com");
      const summarySql: string = prisma.$queryRaw.mock.calls[0][0].strings.join(" ");
      expect(summarySql).toContain("merged_channels AS");
      expect(summarySql).toMatch(
        /SELECT "channelId" FROM viewer_channel_summary[\s\S]*UNION[\s\S]*viewer_channel_lifetime_stats[\s\S]*UNION[\s\S]*daily_watch[\s\S]*UNION[\s\S]*follow_rows/
      );
      expect(summarySql).toContain("LEFT JOIN viewer_channel_summary vcs");
      expect(summarySql).toContain("FROM user_follows");
    });

    it("throttles background summary sync per viewer", async () => {
      const nowSpy = jest.spyOn(Date, "now");
      try {
        const summaryRow = {
          viewerId: "viewer-dz-throttle",
          channelId: "dz-ch",
          twitchChannelId: "tw-dz",
          channelName: "dz-ch",
          displayName: "dz-ch",
          avatarUrl: "avatar",
          category: "Game",
          isLive: false,
          viewerCount: 0,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 1,
          messageCount: 0,
          isExternal: false,
          followedAt: null,
          updatedAt: new Date(),
        };
        prisma.$queryRaw.mockResolvedValue([summaryRow]);
        prisma.$executeRaw.mockResolvedValue(0);
        const syncCalls = () =>
          prisma.$executeRaw.mock.calls.filter((c) =>
            (c[0].strings.join(" ") as string).includes("viewer_channel_lifetime_stats")
          ).length;

        nowSpy.mockReturnValue(1_000_000);
        await getFollowedChannels("viewer-dz-throttle");
        await flushAsync();
        expect(syncCalls()).toBe(1);

        // 5 分鐘內再次快取未命中：不再 sync
        nowSpy.mockReturnValue(1_000_000 + 4 * 60 * 1000);
        await getFollowedChannels("viewer-dz-throttle");
        await flushAsync();
        expect(syncCalls()).toBe(1);

        // 其他觀眾不受影響
        await getFollowedChannels("viewer-dz-other");
        await flushAsync();
        expect(syncCalls()).toBe(2);

        // 超過節流窗：再次 sync
        nowSpy.mockReturnValue(1_000_000 + 5 * 60 * 1000);
        await getFollowedChannels("viewer-dz-throttle");
        await flushAsync();
        expect(syncCalls()).toBe(3);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("refreshViewerChannelSummaryForViewer floors daily minutes and writes totalWatchMin as integer", async () => {
      prisma.$queryRaw.mockResolvedValueOnce([
        {
          id: "floor-ch",
          channelName: "floor-ch",
          isLive: false,
          hasActiveSession: 0,
          currentViewerCount: 0,
          currentStreamStartedAt: null,
          currentGameName: "Game",
          source: "internal",
          displayName: "floor-ch",
          avatarUrl: "avatar",
          totalWatchTimeMinutes: 1,
          totalMessages: 0,
          lastWatchedAt: null,
          followedAt: null,
        },
      ]);
      prisma.viewerChannelSummary.findMany.mockResolvedValue([]);
      prisma.$executeRaw.mockResolvedValue(1);

      await refreshViewerChannelSummaryForViewer("viewer-floor");

      const sourceSql: string = prisma.$queryRaw.mock.calls[0][0].strings.join(" ");
      expect(sourceSql).toContain(
        'FLOOR(SUM("watchSeconds")::float8 / 60)::int AS "dailyWatchMin"'
      );

      const insertSql: string = prisma.$executeRaw.mock.calls
        .find(([q]: [{ strings: readonly string[] }]) =>
          q.strings.join(" ").includes("INSERT INTO viewer_channel_summary")
        )[0]
        .strings.join(" ");
      expect(insertSql).toContain("INSERT INTO viewer_channel_summary");
      expect(insertSql).not.toContain("::float8");
      expect(insertSql).toMatch(/::timestamptz,\s+::integer,\s+::integer,/);
    });

    it("deduplicates concurrent background summary syncs per viewer", async () => {
      let resolveWrite!: (value: number) => void;
      prisma.viewerChannelSummary.findMany.mockResolvedValue([
        {
          channelId: "sync-once",
          channelName: "sync-once",
          displayName: "sync-once",
          avatarUrl: "avatar",
          category: "Game",
          isLive: false,
          viewerCount: 1,
          streamStartedAt: null,
          lastWatched: null,
          totalWatchMin: 3,
          messageCount: 4,
          isExternal: false,
          followedAt: null,
        },
      ]);
      prisma.$executeRaw.mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            resolveWrite = resolve;
          })
      );

      await Promise.all([
        getFollowedChannels("viewer-sync-once"),
        getFollowedChannels("viewer-sync-once"),
      ]);
      await flushAsync();

      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);

      resolveWrite(1);
      await flushAsync();
    });
  });

  describe("refresh and warmup", () => {
    it("refreshViewerChannelSummaryForViewer rebuilds rows and clears cache", async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          id: "c1",
          channelName: "name",
          isLive: false,
          hasActiveSession: 1,
          currentViewerCount: 1,
          currentStreamStartedAt: null,
          currentGameName: null,
          source: "internal",
          displayName: "disp",
          avatarUrl: "avatar",
          totalWatchTimeMinutes: 10,
          totalMessages: 2,
          lastWatchedAt: new Date("2026-02-01T00:00:00.000Z"),
          followedAt: null,
        },
      ]);
      prisma.viewerChannelSummary.findMany.mockResolvedValue([]);
      prisma.$executeRaw.mockResolvedValue(1);

      await refreshViewerChannelSummaryForViewer("viewer-3");

      expect(cache.invalidateTag).toHaveBeenCalledWith("viewer:viewer-3");
      expect(prisma.$executeRaw).toHaveBeenCalled();
    });

    // 寫入失敗要往外丟，讓 job 端能排回 pending 重試
    it("refreshViewerChannelSummaryForViewer rejects when the summary write fails", async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          id: "c-write-fail",
          channelName: "name",
          isLive: false,
          hasActiveSession: 0,
          currentViewerCount: 0,
          currentStreamStartedAt: null,
          currentGameName: null,
          source: "internal",
          displayName: "disp",
          avatarUrl: "avatar",
          totalWatchTimeMinutes: 1,
          totalMessages: 0,
          lastWatchedAt: null,
          followedAt: null,
        },
      ]);
      prisma.viewerChannelSummary.findMany.mockResolvedValue([]);
      prisma.$executeRaw.mockRejectedValueOnce(new Error("insert failed"));

      await expect(refreshViewerChannelSummaryForViewer("viewer-write-fail")).rejects.toThrow(
        "insert failed"
      );
      expect(cache.invalidateTag).not.toHaveBeenCalledWith("viewer:viewer-write-fail");
    });

    // 新增列改 upsert，並發刷新搶先插入同一主鍵時不再整批失敗
    it("refreshViewerChannelSummaryForViewer inserts with ON CONFLICT upsert", async () => {
      prisma.$queryRaw.mockResolvedValue([
        {
          id: "c-upsert",
          channelName: "name",
          isLive: false,
          hasActiveSession: 0,
          currentViewerCount: 0,
          currentStreamStartedAt: null,
          currentGameName: null,
          source: "internal",
          displayName: "disp",
          avatarUrl: "avatar",
          totalWatchTimeMinutes: 1,
          totalMessages: 0,
          lastWatchedAt: null,
          followedAt: null,
        },
      ]);
      prisma.viewerChannelSummary.findMany.mockResolvedValue([]);
      prisma.$executeRaw.mockResolvedValue(1);

      await refreshViewerChannelSummaryForViewer("viewer-upsert");

      const insertSql: string = prisma.$executeRaw.mock.calls
        .find(([q]: [{ strings: readonly string[] }]) =>
          q.strings.join(" ").includes("INSERT INTO viewer_channel_summary")
        )[0]
        .strings.join(" ");
      expect(insertSql).toContain("INSERT INTO viewer_channel_summary");
      expect(insertSql).toContain('ON CONFLICT ("viewerId", "channelId") DO UPDATE SET');
    });

    it("refreshViewerChannelSummaryForViewer deletes summary rows when source is empty", async () => {
      prisma.$queryRaw.mockResolvedValue([]);
      prisma.$executeRaw.mockResolvedValue(1);

      await refreshViewerChannelSummaryForViewer("viewer-empty");

      expect(prisma.viewerChannelSummary.findMany).not.toHaveBeenCalled();
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(cache.invalidateTag).toHaveBeenCalledWith("viewer:viewer-empty");
    });

    it("warmViewerChannelsCache returns when no active viewers", async () => {
      prisma.viewerChannelLifetimeStats.findMany.mockResolvedValue([]);

      await warmViewerChannelsCache(5);

      expect(prisma.viewerChannelLifetimeStats.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 5 })
      );
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it("warmViewerChannelsCache logs rejected warmup jobs", async () => {
      prisma.viewerChannelLifetimeStats.findMany.mockResolvedValue([
        { viewerId: "v1" },
        { viewerId: "v2" },
      ]);

      const callsByViewer = new Map<string, number>();
      prisma.$queryRaw.mockImplementation(async (query: { values?: unknown[] }) => {
        const viewerId = String(query.values?.[0] ?? "");
        const count = (callsByViewer.get(viewerId) || 0) + 1;
        callsByViewer.set(viewerId, count);

        if (viewerId === "v2" && count === 2) {
          throw new Error("boom");
        }

        return [];
      });

      await warmViewerChannelsCache(2);

      // log 帶 hashLogId，不帶 viewerId 明文
      const { hashLogId } = jest.requireActual("../../../utils/log-hash");
      expect(log.warn).toHaveBeenCalledWith(
        "ViewerService",
        `預熱觀眾快取失敗：viewer=${hashLogId("v2")}`,
        expect.any(Error)
      );
      const warmupMessages = (log.warn as jest.Mock).mock.calls
        .map((call: unknown[]) => String(call[1]))
        .filter((msg: string) => msg.includes("預熱觀眾快取失敗"));
      expect(warmupMessages.some((msg: string) => msg.includes("v2"))).toBe(false);
    });

    it("warmViewerChannelsCache uses default limit", async () => {
      prisma.viewerChannelLifetimeStats.findMany.mockResolvedValue([]);

      await warmViewerChannelsCache();

      expect(prisma.viewerChannelLifetimeStats.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 100 })
      );
    });
  });
  // ========== 拆分殘餘缺口（summary persist 邊界） ==========

  describe("YD summary persist gaps", () => {
    const sourceRow = {
      id: "c-new",
      channelName: "new-channel",
      isLive: false,
      hasActiveSession: 0,
      currentViewerCount: 0,
      currentStreamStartedAt: null,
      currentGameName: null,
      source: "internal",
      displayName: "New",
      avatarUrl: null,
      totalWatchTimeMinutes: 40,
      totalMessages: 3,
      lastWatchedAt: null,
      followedAt: null,
    };
    const existingRow = (channelId: string, updatedAt: Date) => ({
      channelId,
      channelName: channelId,
      displayName: channelId,
      avatarUrl: null,
      category: null,
      isLive: false,
      viewerCount: 0,
      streamStartedAt: null,
      lastWatched: null,
      totalWatchMin: 0,
      messageCount: 0,
      isExternal: false,
      followedAt: null,
      updatedAt,
    });
    // Prisma.Sql 的 values 可能巢狀包 Sql（Prisma.join），遞迴攤平取原始值
    const flattenSqlValues = (value: unknown): unknown[] => {
      if (value && typeof value === "object" && "values" in value) {
        return ((value as { values: unknown[] }).values ?? []).flatMap(flattenSqlValues);
      }
      return [value];
    };
    const executedSql = () =>
      prisma.$executeRaw.mock.calls.map(([sql]) => ({
        text: (sql.strings as string[]).join(" "),
        values: flattenSqlValues(sql),
      }));

    beforeEach(() => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([sourceRow]);
      prisma.$executeRaw.mockResolvedValue(1);
    });

    it("does not delete summary rows created after the snapshot", async () => {
      prisma.viewerChannelSummary.findMany.mockResolvedValue([
        existingRow("ghost-old", new Date(Date.now() - 60_000)),
        existingRow("ghost-new", new Date(Date.now() + 60_000)),
      ]);

      await getFollowedChannels("viewer-yd-snapshot");

      const deletes = executedSql().filter((q) => q.text.includes("DELETE FROM"));
      expect(deletes).toHaveLength(1);
      expect(deletes[0]!.values).toContain("ghost-old");
      expect(deletes[0]!.values).not.toContain("ghost-new");
    });

    it("skips all summary writes when viewer is ineligible inside the tx", async () => {
      const { lockViewerEligible } = jest.requireMock("../../../utils/viewer-eligibility");
      (lockViewerEligible as jest.Mock).mockResolvedValueOnce(false);
      prisma.viewerChannelSummary.findMany.mockResolvedValue([]);

      const result = await getFollowedChannels("viewer-yd-ineligible");

      expect(result).toHaveLength(1);
      // 只有 advisory lock 一句 $executeRaw，沒有任何 summary 寫入
      const sql = executedSql();
      expect(sql).toHaveLength(1);
      expect(sql[0]!.text).toContain("pg_advisory_xact_lock");
      expect(prisma.viewerChannelSummary.findMany).not.toHaveBeenCalled();
      expect(prisma.viewerChannelLifetimeStats.findMany).not.toHaveBeenCalled();
    });

    it("clamps negative lifetime watch minutes to zero on insert", async () => {
      prisma.viewerChannelSummary.findMany.mockResolvedValue([]);
      prisma["viewerChannelLifetimeStats"].findMany.mockResolvedValue([
        { channelId: "c-new", totalMessages: 7, totalWatchTimeMinutes: -25 },
      ]);

      await getFollowedChannels("viewer-yd-negative");

      const inserts = executedSql().filter((q) => q.text.includes("INSERT INTO"));
      expect(inserts).toHaveLength(1);
      expect(inserts[0]!.values).toContain(7);
      expect(inserts[0]!.values).toContain(0);
      expect(inserts[0]!.values).not.toContain(-25);
      expect(inserts[0]!.values).not.toContain(40);
    });
  });
});
