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
    // 寫入段包 interactive tx，mock 執行 callback（tx 即 prisma mock）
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
      groupBy: jest.fn(),
    },
    viewerChannelMessageDailyAgg: {
      findMany: jest.fn(),
      groupBy: jest.fn(),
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
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: null },
        _count: 0,
        _min: { date: null },
        _max: { date: null },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: null,
          chatMessages: null,
          subscriptions: null,
          cheers: null,
          totalBits: null,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: null,
          trackingDays: BigInt(0),
          activeDaysLast30: BigInt(0),
          activeDaysLast90: BigInt(0),
          mostActiveMonth: null,
          mostActiveMonthCount: BigInt(0),
        },
      ])
      .mockResolvedValueOnce([
        { channelId, longestStreakDays: BigInt(0), currentStreakDays: BigInt(0) },
      ]);

    await service.aggregateStats(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // 含 advisory lock
  });

  it("should calculate watch time and messages correctly", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 5400 },
        _count: 2,
        _min: { date: new Date("2025-12-01") },
        _max: { date: new Date("2025-12-02") },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 30,
          chatMessages: 20,
          subscriptions: 1,
          cheers: 0,
          totalBits: 100,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: new Date("2025-12-01T00:00:00.000Z"),
          trackingDays: BigInt(2),
          activeDaysLast30: BigInt(2),
          activeDaysLast90: BigInt(2),
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: BigInt(2),
        },
      ])
      .mockResolvedValueOnce([
        { channelId, longestStreakDays: BigInt(2), currentStreakDays: BigInt(0) },
      ]);

    await service.aggregateStats(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // 含 advisory lock
    const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[1][0]; // [0] 是 advisory lock
    expect(sqlArg.strings.join(" ")).toContain('"mostActiveMonth"');
    expect(sqlArg.values).toContain("2025-12");
  });

  // 觀看類欄位只算 watchSeconds > 0 的日子，活動日欄位維持任何活動日
  it("counts sessions/first/last watch only from days with watchSeconds > 0", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 3600 },
        _count: 1,
        _min: { date: new Date("2025-12-05T00:00:00Z") },
        _max: { date: new Date("2025-12-05T00:00:00Z") },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 10,
          chatMessages: 10,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: new Date("2025-12-01T00:00:00.000Z"),
          trackingDays: BigInt(3),
          activeDaysLast30: BigInt(3),
          activeDaysLast90: BigInt(3),
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: BigInt(3),
        },
      ])
      .mockResolvedValueOnce([
        { channelId, longestStreakDays: BigInt(1), currentStreakDays: BigInt(0) },
      ]);

    await service.aggregateStats(viewerId, channelId, { preventDecreases: false });

    expect(prisma.viewerChannelDailyStat.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["channelId"],
        where: { viewerId, channelId: { in: [channelId] }, watchSeconds: { gt: 0 } },
      })
    );
    // 完整重算先拿 advisory lock，upsert 是第二個 $executeRaw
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

    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 1500 },
        _count: 5,
        _min: { date: new Date("2025-12-01") },
        _max: { date: new Date("2025-12-06") },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: null,
          chatMessages: null,
          subscriptions: null,
          cheers: null,
          totalBits: null,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: new Date(`${dates[0]}T00:00:00.000Z`),
          trackingDays: BigInt(5),
          activeDaysLast30: BigInt(5),
          activeDaysLast90: BigInt(5),
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: BigInt(5),
        },
      ])
      .mockResolvedValueOnce([
        { channelId, longestStreakDays: BigInt(3), currentStreakDays: BigInt(2) },
      ]);

    await service.aggregateStats(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // 含 advisory lock
  });

  it("should calculate current streak correctly if active recently", async () => {
    const dates = ["2025-12-15", "2025-12-16"];

    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 600 },
        _count: 2,
        _min: { date: new Date("2025-12-15") },
        _max: { date: new Date("2025-12-16") },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: null,
          chatMessages: null,
          subscriptions: null,
          cheers: null,
          totalBits: null,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: new Date(`${dates[0]}T00:00:00.000Z`),
          trackingDays: BigInt(2),
          activeDaysLast30: BigInt(2),
          activeDaysLast90: BigInt(2),
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: BigInt(2),
        },
      ])
      .mockResolvedValueOnce([
        { channelId, longestStreakDays: BigInt(2), currentStreakDays: BigInt(2) },
      ]);

    await service.aggregateStats(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // 含 advisory lock
  });

  it("prevents key lifetime totals from decreasing by default", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 1800 },
        _count: 1,
        _min: { date: new Date("2025-12-16") },
        _max: { date: new Date("2025-12-16") },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 10,
          chatMessages: 8,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: new Date("2025-12-16T00:00:00.000Z"),
          trackingDays: BigInt(1),
          activeDaysLast30: BigInt(1),
          activeDaysLast90: BigInt(1),
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: BigInt(1),
        },
      ])
      .mockResolvedValueOnce([
        { channelId, longestStreakDays: BigInt(1), currentStreakDays: BigInt(1) },
      ]);

    await service.aggregateStats(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // 含 advisory lock
  });

  it("allows decreases when preventDecreases is false", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 1800 },
        _count: 1,
        _min: { date: new Date("2025-12-16") },
        _max: { date: new Date("2025-12-16") },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 10,
          chatMessages: 8,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: new Date("2025-12-16T00:00:00.000Z"),
          trackingDays: BigInt(1),
          activeDaysLast30: BigInt(1),
          activeDaysLast90: BigInt(1),
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: BigInt(1),
        },
      ])
      .mockResolvedValueOnce([
        { channelId, longestStreakDays: BigInt(1), currentStreakDays: BigInt(1) },
      ]);

    await service.aggregateStats(viewerId, channelId, { preventDecreases: false });

    // advisory lock + upsert 共兩次 $executeRaw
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
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 1200 },
        _count: 1,
        _min: { date: new Date("2025-12-16") },
        _max: { date: new Date("2025-12-16") },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 5,
          chatMessages: 4,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: new Date("2025-12-16T00:00:00.000Z"),
          trackingDays: BigInt(1),
          activeDaysLast30: BigInt(1),
          activeDaysLast90: BigInt(1),
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: BigInt(1),
        },
      ])
      .mockResolvedValueOnce([
        {
          channelId,
          longestStreakDays: BigInt(1),
          currentStreakDays: BigInt(1),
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

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // 含 advisory lock
    expect(prisma.viewerChannelLifetimeStats.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: {
          channel: { select: { channelName: true, streamer: { select: { displayName: true } } } },
        },
      })
    );
    expect(result).toEqual(mockedResult);
  });

  it("aggregateStatsWithChannel defaults preventDecreases to true when options omitted", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 1200 },
        _count: 1,
        _min: { date: new Date("2025-12-16") },
        _max: { date: new Date("2025-12-16") },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 5,
          chatMessages: 4,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: new Date("2025-12-16T00:00:00.000Z"),
          trackingDays: BigInt(1),
          activeDaysLast30: BigInt(1),
          activeDaysLast90: BigInt(1),
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: BigInt(1),
        },
      ])
      .mockResolvedValueOnce([
        {
          channelId,
          longestStreakDays: BigInt(1),
          currentStreakDays: BigInt(1),
        },
      ]);
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue({
      viewerId,
      channelId,
      channel: { channelName: "demo" },
    });

    await service.aggregateStatsWithChannel(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2); // 含 advisory lock
    expect(prisma.viewerChannelLifetimeStats.findUnique).toHaveBeenCalledTimes(1);
  });

  it("aggregateStatsWithChannel raw-upserts then reads channel when preventDecreases is false", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 600 },
        _count: 1,
        _min: { date: new Date("2025-12-16") },
        _max: { date: new Date("2025-12-16") },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 3,
          chatMessages: 2,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: new Date("2025-12-16T00:00:00.000Z"),
          trackingDays: BigInt(1),
          activeDaysLast30: BigInt(1),
          activeDaysLast90: BigInt(1),
          mostActiveMonth: "2025-12",
          mostActiveMonthCount: BigInt(1),
        },
      ])
      .mockResolvedValueOnce([
        {
          channelId,
          longestStreakDays: BigInt(1),
          currentStreakDays: BigInt(1),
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

    // advisory lock + upsert
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect(prisma.viewerChannelLifetimeStats.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: {
          channel: { select: { channelName: true, streamer: { select: { displayName: true } } } },
        },
      })
    );
    expect(result).toEqual(
      expect.objectContaining({
        viewerId,
        channelId,
      })
    );
  });

  // 完全沒有資料時不 upsert 全 0 列，回 null 讓上層走空結構
  it("aggregateStatsWithChannel skips upsert and returns null when stats are all zero", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: null },
        _count: 0,
        _min: { date: null },
        _max: { date: null },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: null,
          chatMessages: null,
          subscriptions: null,
          cheers: null,
          totalBits: null,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: null,
          trackingDays: BigInt(0),
          activeDaysLast30: BigInt(0),
          activeDaysLast90: BigInt(0),
          mostActiveMonth: null,
          mostActiveMonthCount: BigInt(0),
        },
      ])
      .mockResolvedValueOnce([
        { channelId, longestStreakDays: BigInt(0), currentStreakDays: BigInt(0) },
      ]);
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue(null);

    const result = await service.aggregateStatsWithChannel(viewerId, channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1); // 只剩 advisory lock
    expect(result).toBeNull();
  });

  // 視窗閘門已刪除，呼叫即重算，不先 count 猜頻道有沒有變
  // （全量跑超過視窗時早期頻道會被靜默略過、重跑也不收斂）。
  it("updatePercentileRankings executes ranking SQL without a window gate (YN)", async () => {
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(2);

    await service.updatePercentileRankings(channelId);

    expect(prisma.viewerChannelLifetimeStats.count).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[0][0];
    const queryText = sqlArg.strings.join(" ");
    expect(queryText).not.toContain("updatedAt = CURRENT_TIMESTAMP");
    expect(queryText).not.toContain("SELECT ranked.");
    // 全頻道重算，不再只寫近期變動的列；只寫值有變的列
    expect(queryText).not.toContain("JOIN changed");
    expect(queryText).toContain(
      'target."watchTimePercentile" IS DISTINCT FROM desired."watchPercentile"'
    );
    expect(queryText).toContain(
      'target."messagePercentile" IS DISTINCT FROM desired."messagePercentile"'
    );
    // 無視窗 cutoff，SQL 不帶日期參數
    expect(sqlArg.values).not.toContainEqual(expect.any(Date));
    // 同分同名次，PERCENT_RANK 的 ORDER BY 不得帶 id tie-breaker
    expect(queryText).toContain('PERCENT_RANK() OVER (ORDER BY ls."totalWatchTimeMinutes")');
    expect(queryText).toContain('PERCENT_RANK() OVER (ORDER BY ls."totalMessages")');
    expect(queryText).not.toMatch(/PERCENT_RANK\(\) OVER \(ORDER BY [^)]*, id\)/);
    // 母體不足兩人不接回排名值，百分位留空值隱藏排名卡
    expect(queryText).toContain("COUNT(*) OVER () AS population");
    expect(queryText).toContain("r.population > 1");
  });

  // 全頻道 UPDATE 與 flush 死鎖（40P01）時重跑，不停舊值到隔天
  it("updatePercentileRankings retries the ranking UPDATE on deadlock (UZ)", async () => {
    jest.useRealTimers();
    const deadlock = Object.assign(new Error("deadlock detected"), { code: "40P01" });
    (prisma.$executeRaw as jest.Mock).mockRejectedValueOnce(deadlock).mockResolvedValueOnce(2);

    await service.updatePercentileRankings(channelId);

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
  });

  // 空頻道 UPDATE 影響 0 列即正常返回，不需 count 先行判斷。
  it("updatePercentileRankings resolves when UPDATE changes 0 rows (YN)", async () => {
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(0);

    await expect(service.updatePercentileRankings(channelId)).resolves.toBeUndefined();

    expect(prisma.viewerChannelLifetimeStats.count).not.toHaveBeenCalled();
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  // 只剩一層 retry——非暫時性錯誤執行一次就拋，不巢狀重試。
  it("updatePercentileRankings does not retry non-transient errors (YN)", async () => {
    (prisma.$executeRaw as jest.Mock).mockRejectedValueOnce(new Error("syntax error"));

    await expect(service.updatePercentileRankings(channelId)).rejects.toThrow("syntax error");

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("aggregateStats logs and rethrows when calculateStats fails", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockRejectedValueOnce(
      new Error("agg failed")
    );

    await expect(service.aggregateStats(viewerId, channelId)).rejects.toThrow("agg failed");
    // error log 以短 hash 關聯，不含 viewerId 明文
    expect(logger.error).toHaveBeenCalledWith(
      "LifetimeStats",
      expect.stringContaining(`Error aggregating stats for viewer=${hashLogId(viewerId)}`)
    );
    expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain(viewerId);
  });

  it("rejects numeric trackingStartedAt in activity summary (raw 列形狀漂移)", async () => {
    const ts = Date.parse("2025-11-20T15:30:00Z");
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 120 },
        _count: 1,
        _min: { date: null },
        _max: { date: null },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 1,
          chatMessages: 1,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: ts,
          trackingDays: BigInt(1),
          activeDaysLast30: BigInt(1),
          activeDaysLast90: BigInt(1),
          mostActiveMonth: "2025-11",
          mostActiveMonthCount: BigInt(1),
        },
      ])
      .mockResolvedValueOnce([
        {
          channelId,
          longestStreakDays: BigInt(1),
          currentStreakDays: BigInt(1),
        },
      ]);

    await expect(
      service.aggregateStats(viewerId, channelId, { preventDecreases: false })
    ).rejects.toThrow("raw SQL 列形狀不符（lifetime-activity-summary）");
  });

  it("normalizes Date trackingStartedAt in activity summary", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 120 },
        _count: 1,
        _min: { date: null },
        _max: { date: null },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 1,
          chatMessages: 1,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: new Date("2025-11-21T15:30:00.000Z"),
          trackingDays: BigInt(1),
          activeDaysLast30: BigInt(1),
          activeDaysLast90: BigInt(1),
          mostActiveMonth: "2025-11",
          mostActiveMonthCount: BigInt(1),
        },
      ])
      .mockResolvedValueOnce([
        {
          channelId,
          longestStreakDays: BigInt(1),
          currentStreakDays: BigInt(1),
        },
      ]);

    await service.aggregateStats(viewerId, channelId, { preventDecreases: false });

    const sqlArg = (prisma.$executeRaw as jest.Mock).mock.calls[1][0];
    expect(sqlArg.values).toContainEqual(new Date("2025-11-21T00:00:00.000Z"));
  });

  it("rejects non-iso string trackingStartedAt in activity summary (raw 列形狀漂移)", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 120 },
        _count: 1,
        _min: { date: null },
        _max: { date: null },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 1,
          chatMessages: 1,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: "Nov 22 2025 15:30:00 UTC",
          trackingDays: BigInt(1),
          activeDaysLast30: BigInt(1),
          activeDaysLast90: BigInt(1),
          mostActiveMonth: "2025-11",
          mostActiveMonthCount: BigInt(1),
        },
      ])
      .mockResolvedValueOnce([
        {
          channelId,
          longestStreakDays: BigInt(1),
          currentStreakDays: BigInt(1),
        },
      ]);

    await expect(
      service.aggregateStats(viewerId, channelId, { preventDecreases: false })
    ).rejects.toThrow("raw SQL 列形狀不符（lifetime-activity-summary）");
  });

  it("rejects NaN trackingStartedAt in activity summary (raw 列形狀漂移)", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 120 },
        _count: 1,
        _min: { date: null },
        _max: { date: null },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 1,
          chatMessages: 1,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: Number.NaN,
          trackingDays: BigInt(1),
          activeDaysLast30: BigInt(1),
          activeDaysLast90: BigInt(1),
          mostActiveMonth: "2025-11",
          mostActiveMonthCount: BigInt(1),
        },
      ])
      .mockResolvedValueOnce([
        {
          channelId,
          longestStreakDays: BigInt(1),
          currentStreakDays: BigInt(1),
        },
      ]);

    await expect(
      service.aggregateStats(viewerId, channelId, { preventDecreases: false })
    ).rejects.toThrow("raw SQL 列形狀不符（lifetime-activity-summary）");
  });

  it("rejects invalid string trackingStartedAt in activity summary (raw 列形狀漂移)", async () => {
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: { watchSeconds: 120 },
        _count: 1,
        _min: { date: null },
        _max: { date: null },
      },
    ]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([
      {
        channelId,
        _sum: {
          totalMessages: 1,
          chatMessages: 1,
          subscriptions: 0,
          cheers: 0,
          totalBits: 0,
        },
      },
    ]);
    (prisma.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        {
          channelId,
          trackingStartedAt: "not-a-date-value",
          trackingDays: BigInt(1),
          activeDaysLast30: BigInt(1),
          activeDaysLast90: BigInt(1),
          mostActiveMonth: "2025-11",
          mostActiveMonthCount: BigInt(1),
        },
      ])
      .mockResolvedValueOnce([
        {
          channelId,
          longestStreakDays: BigInt(1),
          currentStreakDays: BigInt(1),
        },
      ]);

    await expect(
      service.aggregateStats(viewerId, channelId, { preventDecreases: false })
    ).rejects.toThrow("raw SQL 列形狀不符（lifetime-activity-summary）");
  });
});

describe("aggregateStatsBatch", () => {
  let service: LifetimeStatsAggregatorService;

  beforeEach(() => {
    service = new LifetimeStatsAggregatorService();
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(new Date("2025-12-16T12:00:00Z"));
    (prisma.viewerChannelDailyStat.groupBy as jest.Mock).mockResolvedValue([]);
    (prisma.viewerChannelMessageDailyAgg.groupBy as jest.Mock).mockResolvedValue([]);
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("每 50 配對一個交易，查詢次數與配對數無關", async () => {
    const channelIds = Array.from({ length: 120 }, (_, i) => `ch-${i}`);
    const result = await service.aggregateStatsBatch("v1", channelIds);

    expect(result.succeeded).toHaveLength(120);
    expect(result.failed).toEqual([]);
    // 120 配對 = 3 個交易（50/50/20），每交易 4 組分組查詢
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
    expect(prisma.viewerChannelDailyStat.groupBy).toHaveBeenCalledTimes(3);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(6);
    // 每交易 advisory lock + 一句多列 upsert
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(6);
  });

  it("去重並排序輸入，重複 channelId 不進 upsert", async () => {
    const result = await service.aggregateStatsBatch("v1", ["ch-b", "ch-a", "ch-b"]);
    expect(result.succeeded).toEqual(["ch-a", "ch-b"]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("毒丸列整塊失敗時逐配對 fallback，只計失敗配對", async () => {
    let executeCalls = 0;
    (prisma.$executeRaw as jest.Mock).mockImplementation(async () => {
      executeCalls += 1;
      // 第 1 次 advisory lock、第 2 次整塊 upsert 拋毒丸錯誤；
      // fallback 逐配對（lock+upsert）中 ch-b 的 upsert 再拋
      if (executeCalls === 2 || executeCalls === 6) {
        throw Object.assign(new Error("poison row"), { code: "P2002" });
      }
      return 1;
    });

    const result = await service.aggregateStatsBatch("v1", ["ch-a", "ch-b", "ch-c"]);

    expect(result.succeeded).toEqual(["ch-a", "ch-c"]);
    expect(result.failed.map((f) => f.channelId)).toEqual(["ch-b"]);
  });

  it("基礎設施錯誤整塊計失敗、不拆逐配對", async () => {
    let executeCalls = 0;
    (prisma.$executeRaw as jest.Mock).mockImplementation(async () => {
      executeCalls += 1;
      if (executeCalls === 2) {
        throw Object.assign(new Error("lock timeout"), { code: "55P03" });
      }
      return 1;
    });

    const result = await service.aggregateStatsBatch("v1", ["ch-a", "ch-b", "ch-c"]);

    expect(result.succeeded).toEqual([]);
    expect(result.failed.map((f) => f.channelId)).toEqual(["ch-a", "ch-b", "ch-c"]);
    // 只跑整塊一次（lock + upsert），沒有逐配對 fallback
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("full 模式暫時性錯誤先整塊重試", async () => {
    let executeCalls = 0;
    (prisma.$executeRaw as jest.Mock).mockImplementation(async () => {
      executeCalls += 1;
      if (executeCalls === 2) {
        throw Object.assign(new Error("tx timeout"), { code: "P2028" });
      }
      return 1;
    });

    const promise = service.aggregateStatsBatch("v1", ["ch-a", "ch-b"], {
      preventDecreases: false,
    });
    await jest.advanceTimersByTimeAsync(2000);
    const result = await promise;

    expect(result.succeeded).toEqual(["ch-a", "ch-b"]);
    expect(result.failed).toEqual([]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });
});

// activeDaysLast30/90 視窗以前是 31/91 天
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
