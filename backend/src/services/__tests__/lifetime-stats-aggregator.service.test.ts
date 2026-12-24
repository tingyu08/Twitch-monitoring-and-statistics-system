import {
  getActiveDaysWindowStarts,
  LifetimeStatsAggregatorService,
} from "../lifetime-stats-aggregator.service";
import { prisma } from "../../db/prisma";
import { hashLogId } from "../../utils/log-hash";
import { logger } from "../../utils/logger";

jest.mock("../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    // 第 6 輪審查 EV：寫入段包 interactive tx，mock 執行 callback（tx 即 prisma mock）
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const { prisma: mockPrisma } = jest.requireMock("../../db/prisma") as { prisma: unknown };
      return fn(mockPrisma);
    }),

    viewerChannelLifetimeStats: {
      findUnique: jest.fn(),
      count: jest.fn(),
      upsert: jest.fn(),
    },
    viewerChannelDailyStat: {
      findMany: jest.fn(),
      aggregate: jest.fn(),
    },
    viewerChannelMessageDailyAgg: {
      findMany: jest.fn(),
      aggregate: jest.fn(),
    },
  },
}));

jest.mock("../../utils/viewer-eligibility", () => ({
  lockViewerEligible: jest.fn().mockResolvedValue(true),
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

describe("LifetimeStatsAggregatorService", () => {
  let service: LifetimeStatsAggregatorService;
  const mockDate = new Date("2025-12-16T12:00:00Z");
  const viewerId = "v1";
  const channelId = "c1";

  beforeEach(() => {
    service = new LifetimeStatsAggregatorService();
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(mockDate);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("should aggregate empty stats when no records found", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: null },
      _count: 0,
      _min: { date: null },
      _max: { date: null },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: null,
        chatMessages: null,
        subscriptions: null,
        cheers: null,
        totalBits: null,
      },
    });
    (prisma.$queryRaw as jest.Mock).mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        activeDaysLast30: 0,
        activeDaysLast90: 0,
        mostActiveMonth: null,
        mostActiveMonthCount: 0,
      },
    ]);

    await service.aggregateStats(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // SO：含 advisory lock
  });

  it("should calculate watch time and messages correctly", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 5400 },
      _count: 2,
      _min: { date: new Date("2025-12-01") },
      _max: { date: new Date("2025-12-02") },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 30,
        chatMessages: 20,
        subscriptions: 1,
        cheers: 0,
        totalBits: 100,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: "2025-12-01",
          trackingDays: 2,
          activeDaysLast30: 2,
          activeDaysLast90: 2,
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: 2,
        },
      ])
      .mockResolvedValueOnce([{ longestStreakDays: 2, currentStreakDays: 0 }]);

    await service.aggregateStats(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // SO：含 advisory lock
    const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[1][0]; // SO：[0] 是 advisory lock
    expect(sqlArg.strings.join(" ")).toContain('"mostActiveMonth"');
    expect(sqlArg.values).toContain("2025-12");
  });

  // 第 6 輪審查 CJ：觀看類欄位只算 watchSeconds > 0 的日子，活動日欄位維持任何活動日
  it("counts sessions/first/last watch only from days with watchSeconds > 0", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 3600 },
      _count: 1,
      _min: { date: new Date("2025-12-05T00:00:00Z") },
      _max: { date: new Date("2025-12-05T00:00:00Z") },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 10,
        chatMessages: 10,
        subscriptions: 0,
        cheers: 0,
        totalBits: 0,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: "2025-12-01",
          trackingDays: 3,
          activeDaysLast30: 3,
          activeDaysLast90: 3,
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: 3,
        },
      ])
      .mockResolvedValueOnce([{ longestStreakDays: 1, currentStreakDays: 0 }]);

    await service.aggregateStats(viewerId, channelId, { preventDecreases: false });

    expect(prisma.viewerChannelDailyStat.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { viewerId, channelId, watchSeconds: { gt: 0 } },
      })
    );
    // 第 6 輪審查 KT：完整重算先拿 advisory lock，upsert 是第二個 $executeRaw
    const lockSql = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
    expect(lockSql.strings.join(" ")).toContain("pg_advisory_xact_lock");
    expect(lockSql.values).toContain(727001);
    const values = (prisma.$executeRaw as jest.Mock).mock.calls[1][0].values as unknown[];
    // VALUES 順序：viewerId, channelId, totalWatchTimeMinutes, totalSessions,
    // avgSessionMinutes, firstWatchedAt, lastWatchedAt, 5 個訊息欄位, trackingStartedAt, trackingDays
    expect(values[2]).toBe(60);
    expect(values[3]).toBe(1);
    expect(values[4]).toBe(60);
    expect(values[5]).toEqual(new Date("2025-12-05T00:00:00Z"));
    expect(values[6]).toEqual(new Date("2025-12-05T00:00:00Z"));
    expect(values[12]).toEqual(new Date("2025-12-01"));
    expect(values[13]).toBe(3);
  });

  it("should calculate streak correctly", async () => {
    const dates = ["2025-12-01", "2025-12-02", "2025-12-03", "2025-12-05", "2025-12-06"];

    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 1500 },
      _count: 5,
      _min: { date: new Date("2025-12-01") },
      _max: { date: new Date("2025-12-06") },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: null,
        chatMessages: null,
        subscriptions: null,
        cheers: null,
        totalBits: null,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce(dates.map((d) => ({ d: new Date(d) })))
      .mockResolvedValueOnce([
        {
          activeDaysLast30: 5,
          activeDaysLast90: 5,
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: 5,
        },
      ]);

    await service.aggregateStats(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // SO：含 advisory lock
  });

  it("should calculate current streak correctly if active recently", async () => {
    const dates = ["2025-12-15", "2025-12-16"];

    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 600 },
      _count: 2,
      _min: { date: new Date("2025-12-15") },
      _max: { date: new Date("2025-12-16") },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: null,
        chatMessages: null,
        subscriptions: null,
        cheers: null,
        totalBits: null,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce(dates.map((d) => ({ d: new Date(d) })))
      .mockResolvedValueOnce([
        {
          activeDaysLast30: 2,
          activeDaysLast90: 2,
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: 2,
        },
      ]);

    await service.aggregateStats(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // SO：含 advisory lock
  });

  it("prevents key lifetime totals from decreasing by default", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 1800 },
      _count: 1,
      _min: { date: new Date("2025-12-16") },
      _max: { date: new Date("2025-12-16") },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 10,
        chatMessages: 8,
        subscriptions: 0,
        cheers: 0,
        totalBits: 0,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([{ d: new Date("2025-12-16") }])
      .mockResolvedValueOnce([
        {
          activeDaysLast30: 1,
          activeDaysLast90: 1,
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: 1,
        },
      ]);

    await service.aggregateStats(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // SO：含 advisory lock
  });

  it("allows decreases when preventDecreases is false", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 1800 },
      _count: 1,
      _min: { date: new Date("2025-12-16") },
      _max: { date: new Date("2025-12-16") },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 10,
        chatMessages: 8,
        subscriptions: 0,
        cheers: 0,
        totalBits: 0,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: "2025-12-16",
          trackingDays: 1,
          activeDaysLast30: 1,
          activeDaysLast90: 1,
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: 1,
        },
      ])
      .mockResolvedValueOnce([{ longestStreakDays: 1, currentStreakDays: 1 }]);

    await service.aggregateStats(viewerId, channelId, { preventDecreases: false });

    // 第 6 輪審查 KT：advisory lock + upsert 共兩次 $executeRaw
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect(prisma.viewerChannelLifetimeStats.findUnique).not.toHaveBeenCalled();
    expect(prisma.viewerChannelLifetimeStats.upsert).not.toHaveBeenCalled();
    const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[1][0];
    expect(sqlArg.strings.join(" ")).toContain('"mostActiveMonth" = excluded."mostActiveMonth"');
    expect(sqlArg.values).toContain(30);
    expect(sqlArg.values).toContain(10);
    expect(sqlArg.values).toContain("2025-12");
  });

  it("aggregateStatsWithChannel returns row with channel when preventDecreases is true", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 1200 },
      _count: 1,
      _min: { date: new Date("2025-12-16") },
      _max: { date: new Date("2025-12-16") },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 5,
        chatMessages: 4,
        subscriptions: 0,
        cheers: 0,
        totalBits: 0,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: "2025-12-16",
          trackingDays: 1,
          activeDaysLast30: 1,
          activeDaysLast90: 1,
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: 1,
        },
      ])
      .mockResolvedValueOnce([
        {
          longestStreakDays: 1,
          currentStreakDays: 1,
        },
      ]);

    const mockedResult = {
      viewerId,
      channelId,
      channel: { channelName: "demo" },
      totalWatchTimeMinutes: 20,
    };
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue(mockedResult);

    const result = await service.aggregateStatsWithChannel(viewerId, channelId, {
      preventDecreases: true,
    });

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // SO：含 advisory lock
    expect(prisma.viewerChannelLifetimeStats.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: { channel: { select: { channelName: true } } },
      })
    );
    expect(result).toEqual(mockedResult);
  });

  it("aggregateStatsWithChannel defaults preventDecreases to true when options omitted", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 1200 },
      _count: 1,
      _min: { date: new Date("2025-12-16") },
      _max: { date: new Date("2025-12-16") },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 5,
        chatMessages: 4,
        subscriptions: 0,
        cheers: 0,
        totalBits: 0,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: "2025-12-16",
          trackingDays: 1,
          activeDaysLast30: 1,
          activeDaysLast90: 1,
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: 1,
        },
      ])
      .mockResolvedValueOnce([
        {
          longestStreakDays: 1,
          currentStreakDays: 1,
        },
      ]);
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue({
      viewerId,
      channelId,
      channel: { channelName: "demo" },
    });

    await service.aggregateStatsWithChannel(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // SO：含 advisory lock
    expect(prisma.viewerChannelLifetimeStats.findUnique).toHaveBeenCalledTimes(1);
  });

  it("aggregateStatsWithChannel raw-upserts then reads channel when preventDecreases is false", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 600 },
      _count: 1,
      _min: { date: new Date("2025-12-16") },
      _max: { date: new Date("2025-12-16") },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 3,
        chatMessages: 2,
        subscriptions: 0,
        cheers: 0,
        totalBits: 0,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: "2025-12-16",
          trackingDays: 1,
          activeDaysLast30: 1,
          activeDaysLast90: 1,
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: 1,
        },
      ])
      .mockResolvedValueOnce([
        {
          longestStreakDays: 1,
          currentStreakDays: 1,
        },
      ]);
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue({
      viewerId,
      channelId,
      channel: { channelName: "demo" },
    });

    const result = await service.aggregateStatsWithChannel(viewerId, channelId, {
      preventDecreases: false,
    });

    // 第 6 輪審查 KT：advisory lock + upsert
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect(prisma.viewerChannelLifetimeStats.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: { channel: { select: { channelName: true } } },
      })
    );
    expect(result).toEqual(
      expect.objectContaining({
        viewerId,
        channelId,
      })
    );
  });

  // 第 6 輪審查 BS：完全沒有資料時不 upsert 全 0 列，回 null 讓上層走空結構
  it("aggregateStatsWithChannel skips upsert and returns null when stats are all zero", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: null },
      _count: 0,
      _min: { date: null },
      _max: { date: null },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: null,
        chatMessages: null,
        subscriptions: null,
        cheers: null,
        totalBits: null,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: null,
          trackingDays: 0,
          activeDaysLast30: 0,
          activeDaysLast90: 0,
          mostActiveMonth: null,
          mostActiveMonthCount: 0,
        },
      ])
      .mockResolvedValueOnce([{ longestStreakDays: 0, currentStreakDays: 0 }]);
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue(null);

    const result = await service.aggregateStatsWithChannel(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1); // SO：只剩 advisory lock
    expect(result).toBeNull();
  });

  it("updatePercentileRankings executes ranking SQL when enough rows", async () => {
    (prisma.viewerChannelLifetimeStats.count as jest.Mock)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(2);
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(2);

    await service.updatePercentileRankings(channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
    const queryText = sqlArg.strings.join(" ");
    expect(queryText).not.toContain("updatedAt = CURRENT_TIMESTAMP");
    expect(queryText).not.toContain("SELECT ranked.");
    // 第 6 輪審查 BL：全頻道重算，不再只寫近期變動的列；只寫值有變的列
    expect(queryText).not.toContain("JOIN changed");
    expect(queryText).toContain(
      'target."watchTimePercentile" IS DISTINCT FROM ranked."watchPercentile"'
    );
    expect(queryText).toContain(
      'target."messagePercentile" IS DISTINCT FROM ranked."messagePercentile"'
    );
    // recentCutoff 只用來判斷要不要重算，不再當 UPDATE 範圍
    expect(sqlArg.values).not.toContainEqual(expect.any(Date));
    // 第 6 輪審查 BM：同分同名次，PERCENT_RANK 的 ORDER BY 不得帶 id tie-breaker
    expect(queryText).toContain('PERCENT_RANK() OVER (ORDER BY "totalWatchTimeMinutes")');
    expect(queryText).toContain('PERCENT_RANK() OVER (ORDER BY "totalMessages")');
    expect(queryText).not.toMatch(/PERCENT_RANK\(\) OVER \(ORDER BY [^)]*, id\)/);
  });

  // 第 6 輪審查 UZ：全頻道 UPDATE 與 flush 死鎖（40P01）時重跑，不停舊值到隔天
  it("updatePercentileRankings retries the ranking UPDATE on deadlock (UZ)", async () => {
    jest.useRealTimers();
    (prisma.viewerChannelLifetimeStats.count as jest.Mock)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(2);
    const deadlock = Object.assign(new Error("deadlock detected"), { code: "40P01" });
    (prisma.$executeRaw as jest.Mock).mockRejectedValueOnce(deadlock).mockResolvedValueOnce(2);

    await service.updatePercentileRankings(channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
  });

  it("updatePercentileRankings skips SQL when less than 2 rows", async () => {
    (prisma.viewerChannelLifetimeStats.count as jest.Mock)
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0);

    await service.updatePercentileRankings(channelId);

    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(prisma.viewerChannelLifetimeStats.count).toHaveBeenCalledTimes(2);
  });

  it("updatePercentileRankings returns early when no stats rows", async () => {
    (prisma.viewerChannelLifetimeStats.count as jest.Mock).mockResolvedValueOnce(0);

    await service.updatePercentileRankings(channelId);

    expect(prisma.viewerChannelLifetimeStats.count).toHaveBeenCalledTimes(1);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it("aggregateStats logs and rethrows when calculateStats fails", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockRejectedValueOnce(
      new Error("agg failed")
    );

    await expect(service.aggregateStats(viewerId, channelId)).rejects.toThrow("agg failed");
    // 第 6 輪審查 DP：error log 以短 hash 關聯，不含 viewerId 明文
    expect(logger.error).toHaveBeenCalledWith(
      "LifetimeStats",
      expect.stringContaining(`Error aggregating stats for viewer=${hashLogId(viewerId)}`)
    );
    expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain(viewerId);
  });

  it("normalizes numeric trackingStartedAt in activity summary", async () => {
    const ts = Date.parse("2025-11-20T15:30:00Z");
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 120 },
      _count: 1,
      _min: { date: null },
      _max: { date: null },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 1,
        chatMessages: 1,
        subscriptions: 0,
        cheers: 0,
        totalBits: 0,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: ts,
          trackingDays: 1,
          activeDaysLast30: 1,
          activeDaysLast90: 1,
          mostActiveMonth: "2025-11",
          mostActiveMonthCount: 1,
        },
      ])
      .mockResolvedValueOnce([
        {
          longestStreakDays: 1,
          currentStreakDays: 1,
        },
      ]);

    await service.aggregateStats(viewerId, channelId, { preventDecreases: false });

    const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[1][0];
    expect(sqlArg.values).toContainEqual(new Date("2025-11-20T00:00:00.000Z"));
  });

  it("normalizes Date trackingStartedAt in activity summary", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 120 },
      _count: 1,
      _min: { date: null },
      _max: { date: null },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 1,
        chatMessages: 1,
        subscriptions: 0,
        cheers: 0,
        totalBits: 0,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: new Date("2025-11-21T15:30:00.000Z"),
          trackingDays: 1,
          activeDaysLast30: 1,
          activeDaysLast90: 1,
          mostActiveMonth: "2025-11",
          mostActiveMonthCount: 1,
        },
      ])
      .mockResolvedValueOnce([
        {
          longestStreakDays: 1,
          currentStreakDays: 1,
        },
      ]);

    await service.aggregateStats(viewerId, channelId, { preventDecreases: false });

    const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[1][0];
    expect(sqlArg.values).toContainEqual(new Date("2025-11-21T00:00:00.000Z"));
  });

  it("normalizes non-iso string trackingStartedAt in activity summary", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 120 },
      _count: 1,
      _min: { date: null },
      _max: { date: null },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 1,
        chatMessages: 1,
        subscriptions: 0,
        cheers: 0,
        totalBits: 0,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: "Nov 22 2025 15:30:00 UTC",
          trackingDays: 1,
          activeDaysLast30: 1,
          activeDaysLast90: 1,
          mostActiveMonth: "2025-11",
          mostActiveMonthCount: 1,
        },
      ])
      .mockResolvedValueOnce([
        {
          longestStreakDays: 1,
          currentStreakDays: 1,
        },
      ]);

    await service.aggregateStats(viewerId, channelId, { preventDecreases: false });

    const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[1][0];
    expect(sqlArg.values).toContainEqual(new Date("2025-11-22T00:00:00.000Z"));
  });

  it("falls back to current time when numeric trackingStartedAt is invalid", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 120 },
      _count: 1,
      _min: { date: null },
      _max: { date: null },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 1,
        chatMessages: 1,
        subscriptions: 0,
        cheers: 0,
        totalBits: 0,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: Number.NaN,
          trackingDays: 1,
          activeDaysLast30: 1,
          activeDaysLast90: 1,
          mostActiveMonth: "2025-11",
          mostActiveMonthCount: 1,
        },
      ])
      .mockResolvedValueOnce([
        {
          longestStreakDays: 1,
          currentStreakDays: 1,
        },
      ]);

    await service.aggregateStats(viewerId, channelId, { preventDecreases: false });

    const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[1][0];
    expect(sqlArg.values).toContainEqual(mockDate);
  });

  it("falls back to current time when non-iso string trackingStartedAt is invalid", async () => {
    (prisma.viewerChannelDailyStat.aggregate as jest.Mock).mockResolvedValue({
      _sum: { watchSeconds: 120 },
      _count: 1,
      _min: { date: null },
      _max: { date: null },
    });
    (prisma.viewerChannelMessageDailyAgg.aggregate as jest.Mock).mockResolvedValue({
      _sum: {
        totalMessages: 1,
        chatMessages: 1,
        subscriptions: 0,
        cheers: 0,
        totalBits: 0,
      },
    });
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          trackingStartedAt: "not-a-date-value",
          trackingDays: 1,
          activeDaysLast30: 1,
          activeDaysLast90: 1,
          mostActiveMonth: "2025-11",
          mostActiveMonthCount: 1,
        },
      ])
      .mockResolvedValueOnce([
        {
          longestStreakDays: 1,
          currentStreakDays: 1,
        },
      ]);

    await service.aggregateStats(viewerId, channelId, { preventDecreases: false });

    const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[1][0];
    expect(sqlArg.values).toContainEqual(mockDate);
  });
});

// 第 6 輪審查 BU：activeDaysLast30/90 視窗以前是 31/91 天
describe("getActiveDaysWindowStarts", () => {
  it("covers exactly 30/90 calendar days including today (UTC)", () => {
    const now = new Date("2026-12-11T23:30:00.000Z");
    const { thirtyDaysAgo, ninetyDaysAgo } = getActiveDaysWindowStarts(now);

    expect(thirtyDaysAgo.toISOString()).toBe("2026-11-12T00:00:00.000Z");
    expect(ninetyDaysAgo.toISOString()).toBe("2026-09-13T00:00:00.000Z");

    const dayMs = 24 * 60 * 60 * 1000;
    const today = Date.UTC(2026, 11, 11);
    expect((today - thirtyDaysAgo.getTime()) / dayMs + 1).toBe(30);
    expect((today - ninetyDaysAgo.getTime()) / dayMs + 1).toBe(90);
  });
});
