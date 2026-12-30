jest.mock("../../../db/prisma", () => ({
  prisma: {
    viewerChannelMessageDailyAgg: {
      findMany: jest.fn(),
    },
    streamSession: {
      findMany: jest.fn(),
    },
    channel: {
      findUnique: jest.fn(),
    },
  },
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    getOrSetWithTags: jest.fn(async (_key: string, factory: () => Promise<unknown>) => factory()),
  },
  CacheTTL: { MEDIUM: 300, SHORT: 60 },
  getAdaptiveTTL: jest.fn(() => 300),
}));

jest.mock("../../../utils/logger", () => ({
  logger: { debug: jest.fn(), info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));

import { channelExists, getViewerMessageStats } from "../viewer-message-stats.service";
import { prisma as prismaClient } from "../../../db/prisma";
import { scopedTable } from "../../../../test-helpers/owner-scope";

const prisma = prismaClient as unknown as {
  viewerChannelMessageDailyAgg: { findMany: jest.Mock };
  streamSession: { findMany: jest.Mock };
  channel: { findUnique: jest.Mock };
};

function makeAgg(
  date: Date,
  overrides: Partial<{
    totalMessages: number;
    chatMessages: number;
    subscriptions: number;
    cheers: number;
    giftSubs: number;
    raids: number;
    totalBits: number;
  }> = {}
) {
  return {
    date,
    totalMessages: 10,
    chatMessages: 8,
    subscriptions: 1,
    cheers: 0,
    giftSubs: 0,
    raids: 0,
    totalBits: 0,
    ...overrides,
  };
}

describe("getViewerMessageStats", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // 預設查不到場次，平均每場退回活躍日數（既有斷言口徑）
    prisma.streamSession.findMany.mockResolvedValue([]);
  });

  describe("正常聚合計算", () => {
    it("應正確加總多日的訊息統計", async () => {
      const aggs = [
        makeAgg(new Date("2026-01-10"), { totalMessages: 5, chatMessages: 5, totalBits: 0 }),
        makeAgg(new Date("2026-01-15"), {
          totalMessages: 15,
          chatMessages: 10,
          cheers: 1,
          totalBits: 100,
        }),
      ];
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue(aggs);

      const result = await getViewerMessageStats("viewer1", "channel1", "2026-01-01", "2026-01-31");

      expect(result.channelId).toBe("channel1");
      expect(result.summary.totalMessages).toBe(20);
      expect(result.summary.avgMessagesPerStream).toBe(10); // 20 / 2
      expect(result.interactionBreakdown.totalBits).toBe(100);
      expect(result.dailyBreakdown).toHaveLength(2);
    });

    it("同頻道有他人留言時只統計本人", async () => {
      const own = makeAgg(new Date("2026-01-10"), { totalMessages: 5 });
      const others = makeAgg(new Date("2026-01-11"), { totalMessages: 900 });
      prisma.viewerChannelMessageDailyAgg.findMany.mockImplementation(
        scopedTable([
          { ...own, viewerId: "viewer1", channelId: "channel1" },
          { ...others, viewerId: "viewer2", channelId: "channel1" },
        ]).findMany
      );

      const result = await getViewerMessageStats("viewer1", "channel1", "2026-01-01", "2026-01-31");

      expect(result.summary.totalMessages).toBe(5);
      expect(result.dailyBreakdown.map((day) => day.date)).toEqual(["2026-01-10"]);
    });

    // 平均每場分母是場次數，不是活躍日數
    it("同日兩場時平均每場應除以場次數（UO）", async () => {
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([
        makeAgg(new Date("2026-01-10"), { totalMessages: 80 }),
      ]);
      prisma.streamSession.findMany.mockResolvedValue([
        {
          startedAt: new Date("2026-01-10T02:00:00.000Z"),
          endedAt: new Date("2026-01-10T05:00:00.000Z"),
        },
        {
          startedAt: new Date("2026-01-10T12:00:00.000Z"),
          endedAt: new Date("2026-01-10T15:00:00.000Z"),
        },
      ]);

      const result = await getViewerMessageStats("viewer1", "channel1", "2026-01-01", "2026-01-31");

      expect(result.summary.avgMessagesPerStream).toBe(40); // 80 / 2 場，非 80 / 1 天
    });

    it("跨 UTC 午夜一場時平均每場應只除以一場（UO）", async () => {
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([
        makeAgg(new Date("2026-01-10"), { totalMessages: 40 }),
        makeAgg(new Date("2026-01-11"), { totalMessages: 40 }),
      ]);
      prisma.streamSession.findMany.mockResolvedValue([
        {
          startedAt: new Date("2026-01-10T22:00:00.000Z"),
          endedAt: new Date("2026-01-11T02:00:00.000Z"),
        },
      ]);

      const result = await getViewerMessageStats("viewer1", "channel1", "2026-01-01", "2026-01-31");

      expect(result.summary.avgMessagesPerStream).toBe(80); // 80 / 1 場，非 80 / 2 天
    });

    it("場次與活躍日不重疊時退回活躍日數（UO）", async () => {
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([
        makeAgg(new Date("2026-01-10"), { totalMessages: 20 }),
        makeAgg(new Date("2026-01-15"), { totalMessages: 20 }),
      ]);
      prisma.streamSession.findMany.mockResolvedValue([
        {
          startedAt: new Date("2026-01-12T02:00:00.000Z"),
          endedAt: new Date("2026-01-12T05:00:00.000Z"),
        },
      ]);

      const result = await getViewerMessageStats("viewer1", "channel1", "2026-01-01", "2026-01-31");

      expect(result.summary.avgMessagesPerStream).toBe(20); // 40 / 2 天
    });

    it("應從所有日期中找出最活躍日", async () => {
      const aggs = [
        makeAgg(new Date("2026-01-10"), { totalMessages: 5 }),
        makeAgg(new Date("2026-01-15"), { totalMessages: 25 }),
        makeAgg(new Date("2026-01-20"), { totalMessages: 8 }),
      ];
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue(aggs);

      const result = await getViewerMessageStats("viewer1", "channel1");

      expect(result.summary.mostActiveDate).toBe("2026-01-15");
      expect(result.summary.mostActiveDateCount).toBe(25);
    });

    it("應將 lastMessageAt 設為最後一筆聚合的日期", async () => {
      const aggs = [makeAgg(new Date("2026-01-10")), makeAgg(new Date("2026-01-20"))];
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue(aggs);

      const result = await getViewerMessageStats("viewer1", "channel1");

      expect(result.summary.lastMessageAt).toBe("2026-01-20");
    });

    it("應正確拆分各互動類型計數", async () => {
      const agg = makeAgg(new Date("2026-01-10"), {
        totalMessages: 20,
        chatMessages: 10,
        subscriptions: 3,
        cheers: 2,
        giftSubs: 1,
        raids: 1,
        totalBits: 500,
      });
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([agg]);

      const result = await getViewerMessageStats("viewer1", "channel1");

      expect(result.interactionBreakdown.chatMessages).toBe(10);
      expect(result.interactionBreakdown.subscriptions).toBe(3);
      expect(result.interactionBreakdown.cheers).toBe(2);
      expect(result.interactionBreakdown.giftSubs).toBe(1);
      expect(result.interactionBreakdown.raids).toBe(1);
      expect(result.interactionBreakdown.totalBits).toBe(500);
    });

    it("應在 dailyBreakdown 中正確格式化日期字串", async () => {
      const aggs = [makeAgg(new Date("2026-01-05"))];
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue(aggs);

      const result = await getViewerMessageStats("viewer1", "channel1");

      expect(result.dailyBreakdown[0]!.date).toBe("2026-01-05");
    });
  });

  describe("無資料邊界情況", () => {
    it("沒有資料時應回傳全部為零的統計", async () => {
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([]);

      const result = await getViewerMessageStats("viewer1", "channel1");

      expect(result.summary.totalMessages).toBe(0);
      expect(result.summary.avgMessagesPerStream).toBe(0);
      expect(result.summary.mostActiveDate).toBeNull();
      expect(result.summary.lastMessageAt).toBeNull();
      expect(result.dailyBreakdown).toHaveLength(0);
      expect(result.interactionBreakdown.chatMessages).toBe(0);
    });
  });

  describe("日期範圍驗證", () => {
    it("未傳入日期時應預設為最近 30 天", async () => {
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([]);

      await getViewerMessageStats("viewer1", "channel1");

      const call = prisma.viewerChannelMessageDailyAgg.findMany.mock.calls[0][0];
      const startDate = call.where.date.gte as Date;
      const endDate = call.where.date.lte as Date;
      const diffDays = Math.round(
        (endDate.getTime() - startDate.getTime()) / (24 * 60 * 60 * 1000)
      );
      // start ceil/end floor 到 UTC 午夜，實際涵蓋 30 列、跨度 29 天
      expect(diffDays).toBe(29);
    });

    // 帶時分的起訖正規化到 UTC 午夜，key 與查詢一致
    it("帶時分的日期應正規化（start ceil、end floor）且 key 一致", async () => {
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([]);
      const { cacheManager } = jest.requireMock("../../../utils/cache-manager") as {
        cacheManager: { getOrSetWithTags: jest.Mock };
      };

      const result = await getViewerMessageStats(
        "viewer1",
        "channel1",
        "2026-01-01T15:00:00.000Z",
        "2026-01-31T10:00:00.000Z"
      );

      const call = prisma.viewerChannelMessageDailyAgg.findMany.mock.calls[0][0];
      expect((call.where.date.gte as Date).toISOString()).toBe("2026-01-02T00:00:00.000Z");
      expect((call.where.date.lte as Date).toISOString()).toBe("2026-01-31T00:00:00.000Z");
      expect(cacheManager.getOrSetWithTags.mock.calls[0][0]).toContain(
        "msgstats:2026-01-02:2026-01-31"
      );
      expect(result.timeRange).toEqual({ startDate: "2026-01-02", endDate: "2026-01-31" });
    });

    it("startDate > endDate 時應 fallback 為最近 30 天", async () => {
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([]);

      await getViewerMessageStats("viewer1", "channel1", "2026-02-01", "2026-01-01");

      const call = prisma.viewerChannelMessageDailyAgg.findMany.mock.calls[0][0];
      const start = call.where.date.gte as Date;
      const end = call.where.date.lte as Date;
      const diffDays = Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000));
      expect(diffDays).toBeCloseTo(30, 0);
    });

    it("日期範圍超過 365 天時應截斷至 365 天", async () => {
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([]);

      // startDate 遠超 365 天前
      await getViewerMessageStats("viewer1", "channel1", "2020-01-01", "2026-01-01");

      const call = prisma.viewerChannelMessageDailyAgg.findMany.mock.calls[0][0];
      const start = call.where.date.gte as Date;
      const end = new Date("2026-01-01");
      const diffDays = Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000));
      expect(diffDays).toBeLessThanOrEqual(365);
    });

    it("傳入無效日期字串時應正常執行不拋出例外", async () => {
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([]);

      await expect(
        getViewerMessageStats("viewer1", "channel1", "invalid-date", "also-invalid")
      ).resolves.not.toThrow();
    });

    // 超出範圍年份 fallback，不拋 RangeError
    it("傳入超出範圍年份時應 fallback 不拋出例外", async () => {
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([]);

      await expect(
        getViewerMessageStats("viewer1", "channel1", undefined, "-271821-04-20")
      ).resolves.not.toThrow();
      await expect(
        getViewerMessageStats("viewer1", "channel1", "-100000-01-01", "9999-12-31")
      ).resolves.not.toThrow();
    });

    it("應在回傳結果中包含正確的 timeRange", async () => {
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([]);

      const result = await getViewerMessageStats("viewer1", "channel1", "2026-01-01", "2026-01-31");

      expect(result.timeRange.startDate).toBe("2026-01-01");
      expect(result.timeRange.endDate).toBe("2026-01-31");
    });
  });

  describe("快取 key 格式", () => {
    it("應以 viewerId、channelId 與日期區間為快取 key", async () => {
      const { cacheManager } = jest.requireMock("../../../utils/cache-manager") as {
        cacheManager: { getOrSetWithTags: jest.Mock };
      };
      prisma.viewerChannelMessageDailyAgg.findMany.mockResolvedValue([]);

      await getViewerMessageStats("viewer1", "channel1", "2026-01-01", "2026-01-31");

      const cacheKey = cacheManager.getOrSetWithTags.mock.calls[0][0] as string;
      expect(cacheKey).toContain("viewer:viewer1");
      expect(cacheKey).toContain("channel:channel1");
      expect(cacheKey).toContain("msgstats");
    });
  });
});

// 自 controller 移入的存在檢查，查詢逐字鎖定
describe("channelExists", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("頻道存在回 true，查詢只 select id", async () => {
    prisma.channel.findUnique.mockResolvedValue({ id: "channel1" });

    await expect(channelExists("channel1")).resolves.toBe(true);
    expect(prisma.channel.findUnique).toHaveBeenCalledWith({
      where: { id: "channel1" },
      select: { id: true },
    });
  });

  it("頻道不存在回 false", async () => {
    prisma.channel.findUnique.mockResolvedValue(null);

    await expect(channelExists("missing")).resolves.toBe(false);
  });

  it("查詢 throw 原樣傳播（不吞成 false 變 404）", async () => {
    const dbError = new Error("db down");
    prisma.channel.findUnique.mockRejectedValue(dbError);

    await expect(channelExists("channel1")).rejects.toBe(dbError);
  });
});
