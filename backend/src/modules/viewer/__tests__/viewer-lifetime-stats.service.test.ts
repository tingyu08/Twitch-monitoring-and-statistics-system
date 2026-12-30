jest.mock("../../../db/prisma", () => ({
  prisma: {
    viewerChannelLifetimeStats: {
      findUnique: jest.fn(),
    },
    channel: {
      findUnique: jest.fn(),
    },
  },
}));

jest.mock("../../../services/privacy-consent.service", () => ({
  privacyConsentService: {
    getCollectSettings: jest.fn().mockResolvedValue({
      collectDailyWatchTime: true,
      collectWatchTimeDistribution: true,
      collectMonthlyAggregates: true,
      collectChatMessages: true,
      collectInteractions: true,
      collectInteractionFrequency: true,
      collectBadgeProgress: true,
      collectFootprintData: true,
      collectRankings: true,
      collectRadarAnalysis: true,
    }),
  },
}));

jest.mock("../../../services/badge.service", () => ({
  badgeService: {
    checkBadges: jest.fn(),
  },
}));

jest.mock("../../../services/lifetime-stats-aggregator.service", () => ({
  lifetimeStatsAggregator: {
    aggregateStatsWithChannel: jest.fn(),
  },
}));

jest.mock("../../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { prisma } from "../../../db/prisma";
import { badgeService } from "../../../services/badge.service";
import { lifetimeStatsAggregator } from "../../../services/lifetime-stats-aggregator.service";
import { privacyConsentService } from "../../../services/privacy-consent.service";
import { logger } from "../../../utils/logger";
import { ViewerLifetimeStatsService } from "../viewer-lifetime-stats.service";
import { LifetimeStatsChannelNotFoundError } from "../viewer-lifetime-stats.errors";

describe("ViewerLifetimeStatsService", () => {
  const service = new ViewerLifetimeStatsService();

  const baseStat = {
    id: "stat-1",
    totalSessions: 40,
    trackingStartedAt: new Date("2025-01-01T00:00:00.000Z"),
    viewerId: "v1",
    channelId: "c1",
    totalWatchTimeMinutes: 1200,
    avgSessionMinutes: 30,
    firstWatchedAt: new Date("2025-01-01T00:00:00.000Z"),
    lastWatchedAt: new Date("2025-01-10T00:00:00.000Z"),
    totalMessages: 400,
    totalChatMessages: 350,
    totalSubscriptions: 3,
    totalCheers: 4,
    totalBits: 500,
    trackingDays: 20,
    longestStreakDays: 7,
    currentStreakDays: 2,
    activeDaysLast30: 10,
    activeDaysLast90: 25,
    mostActiveMonth: "2025-01",
    mostActiveMonthCount: 15,
    watchTimePercentile: 80,
    messagePercentile: 70,
    createdAt: new Date(),
    updatedAt: new Date(),
    channel: {
      channelName: "Demo Channel",
    },
  };

  // 既有列與重新彙總的結果相同（沒有新活動）
  function mockUnchangedStat(stat: object): void {
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue(stat);
    (lifetimeStatsAggregator.aggregateStatsWithChannel as jest.Mock).mockResolvedValue(stat);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    (prisma.channel.findUnique as jest.Mock).mockResolvedValue({ id: "c1" });
  });

  it("returns mapped lifetime stats when existing record found", async () => {
    mockUnchangedStat(baseStat);
    (badgeService.checkBadges as jest.Mock).mockReturnValue([{ key: "watchtime" }]);

    const result = await service.getStats("v1", "c1");

    expect(prisma.viewerChannelLifetimeStats.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { viewerId_channelId: { viewerId: "v1", channelId: "c1" } },
      })
    );
    expect(badgeService.checkBadges).toHaveBeenCalledWith(baseStat);
    expect(result).toEqual(
      expect.objectContaining({
        channelId: "c1",
        channelName: "Demo Channel",
        badges: [{ key: "watchtime" }],
        lifetimeStats: expect.objectContaining({
          watchTime: expect.objectContaining({ totalHours: 20 }),
          messages: expect.objectContaining({ totalMessages: 400 }),
          loyalty: expect.objectContaining({ trackingDays: 20 }),
        }),
      })
    );
  });

  it("runs on-demand aggregation when no cached stat exists", async () => {
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue(null);
    (lifetimeStatsAggregator.aggregateStatsWithChannel as jest.Mock).mockResolvedValue(baseStat);
    (badgeService.checkBadges as jest.Mock).mockReturnValue([]);

    const result = await service.getStats("v1", "c1");

    expect(lifetimeStatsAggregator.aggregateStatsWithChannel).toHaveBeenCalledWith("v1", "c1");
    expect(result).toEqual(expect.objectContaining({ channelName: "Demo Channel" }));
  });

  // 無統計時回空結構（帶真實頻道名）而非 null，前端據 lifetimeStats:null 顯示空狀態；
  // 沒有排名母體，hiddenSections 必須含 rankings，否則佔位零值顯示假排名
  it("returns empty structure with channel name when no data even after aggregation", async () => {
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue(null);
    (lifetimeStatsAggregator.aggregateStatsWithChannel as jest.Mock).mockResolvedValue(null);
    (prisma.channel.findUnique as jest.Mock).mockResolvedValue({
      id: "c1",
      channelName: "demo",
      streamer: { displayName: "Demo Channel" },
    });

    const result = await service.getStats("v1", "c1");

    expect(result).toEqual(
      expect.objectContaining({
        channelId: "c1",
        channelName: "demo",
        channelDisplayName: "Demo Channel",
        lifetimeStats: null,
        hiddenSections: ["rankings"],
      })
    );
  });

  // 清單頁顯示實況主的顯示名稱、沒有實況主列才顯示帳號；足跡頁三條回應
  // 路徑（有統計、無統計、足跡開關關閉）都必須同口徑，否則兩頁名稱不同
  it.each([
    ["the streamer display name", { displayName: "示範頻道" }, "示範頻道"],
    ["the login when there is no streamer row", null, "demo_login"],
  ])("shows %s on every response path", async (_label, streamer, expected) => {
    const channel = { channelName: "demo_login", streamer };
    const findStat = prisma.viewerChannelLifetimeStats.findUnique as jest.Mock;
    const aggregate = lifetimeStatsAggregator.aggregateStatsWithChannel as jest.Mock;
    (prisma.channel.findUnique as jest.Mock).mockResolvedValue({ id: "c1", ...channel });
    (badgeService.checkBadges as jest.Mock).mockReturnValue([]);
    const settings = await privacyConsentService.getCollectSettings("v1");

    mockUnchangedStat({ ...baseStat, channel });
    const withStats = await service.getStats("v1", "c1");
    // 彙總期間列被清除或刪除：沒有統計，但頻道名仍要在
    aggregate.mockResolvedValue(null);
    const removedStats = await service.getStats("v1", "c1");
    findStat.mockResolvedValue(null);
    const withoutStats = await service.getStats("v1", "c1");
    const footprintOff = await service.getStats("v1", "c1", {
      ...settings,
      collectFootprintData: false,
    });

    const names = { channelName: "demo_login", channelDisplayName: expected };
    expect(withStats).toMatchObject({ ...names, lifetimeStats: { rankings: {} } });
    expect(removedStats).toMatchObject({ ...names, lifetimeStats: null });
    expect(withoutStats).toMatchObject({ ...names, hiddenSections: ["rankings"] });
    expect(footprintOff).toMatchObject({ ...names, hiddenSections: ["footprint"] });
    // mock 不理會 select：漏選 streamer 時真資料永遠拿不到顯示名稱
    const channelSelect = expect.objectContaining({
      channelName: true,
      streamer: { select: { displayName: true } },
    });
    expect(findStat).toHaveBeenCalledWith(
      expect.objectContaining({ include: { channel: { select: channelSelect } } })
    );
    const channelCalls = (prisma.channel.findUnique as jest.Mock).mock.calls;
    expect(channelCalls).toHaveLength(2);
    for (const [args] of channelCalls) {
      expect(args).toEqual(expect.objectContaining({ select: channelSelect }));
    }
  });

  // 不存在的 channel 直接丟 not-found，不進入彙總（不寫 DB）
  it("throws LifetimeStatsChannelNotFoundError without aggregating when channel is missing", async () => {
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.channel.findUnique as jest.Mock).mockResolvedValue(null);

    await expect(service.getStats("v1", "missing")).rejects.toBeInstanceOf(
      LifetimeStatsChannelNotFoundError
    );
    expect(lifetimeStatsAggregator.aggregateStatsWithChannel).not.toHaveBeenCalled();
  });

  it("does not query channel when lifetime stat already exists", async () => {
    mockUnchangedStat(baseStat);
    (badgeService.checkBadges as jest.Mock).mockReturnValue([]);

    await service.getStats("v1", "c1");

    expect(prisma.channel.findUnique).not.toHaveBeenCalled();
  });

  // 心跳與訊息 flush 只累加總量，其餘欄位停在上次彙總。欄位都有值
  // 不代表是現值（只看天數為 0 或月份為空值會漏掉第二列），一律要重新彙總
  it.each([
    [
      "has never been aggregated",
      { trackingDays: 0, longestStreakDays: 0, currentStreakDays: 0, mostActiveMonth: null },
    ],
    [
      "was aggregated before the latest activity",
      { avgSessionMinutes: 5, trackingDays: 1, longestStreakDays: 1, currentStreakDays: 1 },
    ],
  ])("returns re-aggregated stats when the stored row %s", async (_label, outdated) => {
    const stored = { ...baseStat, ...outdated };
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue(stored);
    (lifetimeStatsAggregator.aggregateStatsWithChannel as jest.Mock).mockResolvedValue(baseStat);
    (badgeService.checkBadges as jest.Mock).mockReturnValue([]);

    const result = await service.getStats("v1", "c1");

    expect(lifetimeStatsAggregator.aggregateStatsWithChannel).toHaveBeenCalledWith("v1", "c1");
    expect(prisma.channel.findUnique).not.toHaveBeenCalled();
    expect(badgeService.checkBadges).toHaveBeenCalledWith(baseStat);
    expect(result).toEqual(
      expect.objectContaining({
        lifetimeStats: expect.objectContaining({
          watchTime: expect.objectContaining({ totalMinutes: 1200, avgSessionMinutes: 30 }),
          loyalty: { trackingDays: 20, longestStreakDays: 7, currentStreakDays: 2 },
          activity: expect.objectContaining({ mostActiveMonth: "2025-01" }),
        }),
      })
    );
  });

  // 重新彙總要等觀眾寫入鎖，可能逾時：有既有列就先回既有值，不讓整頁失敗
  it("falls back to the stored row when re-aggregation fails", async () => {
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue(baseStat);
    (lifetimeStatsAggregator.aggregateStatsWithChannel as jest.Mock).mockRejectedValue(
      new Error("lock timeout")
    );
    (badgeService.checkBadges as jest.Mock).mockReturnValue([]);

    const result = await service.getStats("v1", "c1");

    expect(result).toMatchObject({
      lifetimeStats: { watchTime: { totalMinutes: 1200, avgSessionMinutes: 30 } },
    });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  // 等到彙總交易自己逾時才退回，瀏覽器早已斷線、使用者看到整頁錯誤
  it("falls back to the stored row after 5 seconds when re-aggregation hangs", async () => {
    jest.useFakeTimers();
    try {
      (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue(baseStat);
      (lifetimeStatsAggregator.aggregateStatsWithChannel as jest.Mock).mockReturnValue(
        new Promise(() => {})
      );
      (badgeService.checkBadges as jest.Mock).mockReturnValue([]);
      const settled = jest.fn();

      const pending = service.getStats("v1", "c1").then(settled);
      await jest.advanceTimersByTimeAsync(4_999);
      expect(settled).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await pending;

      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({
          lifetimeStats: expect.objectContaining({
            watchTime: expect.objectContaining({ totalMinutes: 1200 }),
          }),
        })
      );
      expect(logger.warn).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  // 沒有既有列可退：吞掉錯誤會把「查詢失敗」顯示成「沒有任何觀看紀錄」
  it("propagates the aggregation error when there is no stored row", async () => {
    (prisma.viewerChannelLifetimeStats.findUnique as jest.Mock).mockResolvedValue(null);
    (lifetimeStatsAggregator.aggregateStatsWithChannel as jest.Mock).mockRejectedValue(
      new Error("lock timeout")
    );

    await expect(service.getStats("v1", "c1")).rejects.toThrow("lock timeout");
  });

  it("caps and rounds radar scores at expected thresholds", () => {
    const radar = service["calculateRadarScores"]({
      ...baseStat,
      totalWatchTimeMinutes: 500 * 60,
      totalMessages: 2000,
      trackingDays: 365,
      activeDaysLast30: 30,
      totalBits: 10000,
      totalSubscriptions: 12,
    });

    expect(radar).toEqual({
      watchTime: 100,
      interaction: 100,
      loyalty: 100,
      activity: 100,
      contribution: 100,
      community: 100,
    });
  });

  // 百分位為空值（未計算或母體不足兩人）時值佔位零且隱藏排名卡，
  // 不可顯示「前百分之百」假值
  it("falls back percentile rankings to 0 when null", async () => {
    mockUnchangedStat({
      ...baseStat,
      watchTimePercentile: null,
      messagePercentile: null,
    });
    (badgeService.checkBadges as jest.Mock).mockReturnValue([]);

    const result = await service.getStats("v1", "c1");

    expect(result).toEqual(
      expect.objectContaining({
        hiddenSections: ["rankings"],
        lifetimeStats: expect.objectContaining({
          rankings: {
            watchTimePercentile: 0,
            messagePercentile: 0,
          },
        }),
      })
    );
  });
});
