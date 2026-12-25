/**
 * Tests for ChannelStatsSyncJob
 * Covers: isRunning guard, empty channels, syncChannelStats, updateDailyStats paths
 */

import { ChannelStatsSyncJob, __channelStatsTestables } from "../channel-stats-sync.job";

// ── Mocks ──────────────────────────────────────────────────────────────────

jest.mock("../../db/prisma", () => ({
  prisma: {
    channel: {
      findMany: jest.fn(),
      update: jest.fn(),
    },
    streamSession: {
      findMany: jest.fn(),
    },
    $executeRaw: jest.fn(),
  },
}));

jest.mock("../../services/unified-twitch.service", () => ({
  unifiedTwitchService: {
    getChannelInfoByIds: jest.fn(),
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn(async (_key: string, op: () => Promise<unknown>) => op()),
}));

jest.mock("../../utils/job-circuit-breaker", () => ({
  shouldSkipForCircuitBreaker: jest.fn().mockReturnValue(false),
  recordJobSuccess: jest.fn(),
  recordJobFailure: jest.fn(),
}));

jest.mock("node-cron", () => {
  const mockSchedule = jest.fn();
  return {
    default: { schedule: mockSchedule },
    schedule: mockSchedule,
  };
});

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn().mockResolvedValue(0) },
}));

jest.mock("../../services/chat-listener-manager", () => ({
  chatListenerManager: { stopListening: jest.fn().mockResolvedValue(undefined) },
}));

// Mock Prisma.sql / Prisma.join so updateDailyStats does not throw
jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (...args: unknown[]) => args,
    join: (arr: unknown[]) => arr,
  },
}));

// ── Import mocked modules AFTER jest.mock calls ──────────────────────────
import { prisma } from "../../db/prisma";
import { unifiedTwitchService } from "../../services/unified-twitch.service";
import cron from "node-cron";
import { shouldSkipForCircuitBreaker } from "../../utils/job-circuit-breaker";
import { chatListenerManager } from "../../services/chat-listener-manager";
import { cacheManager } from "../../utils/cache-manager";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

// ── Helpers ────────────────────────────────────────────────────────────────

function makeChannel(
  overrides: Partial<{ id: string; channelName: string; twitchChannelId: string }> = {}
) {
  return {
    id: "ch1",
    channelName: "streamer1",
    twitchChannelId: "twitch-1",
    ...overrides,
  };
}

function setupEmptyDailyStats() {
  (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("ChannelStatsSyncJob", () => {
  let job: ChannelStatsSyncJob;

  beforeEach(() => {
    jest.clearAllMocks();
    resetJobStatusForTests();
    job = new ChannelStatsSyncJob();
    // Default: no active sessions for daily stats
    setupEmptyDailyStats();
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);
  });

  // ── isRunning guard ────────────────────────────────────────────────────

  describe("isRunning guard", () => {
    it("should skip concurrent execution and return zeros immediately", async () => {
      // Arrange: first call blocks, second call should be skipped
      let resolveFirst!: () => void;
      const firstCallBlocker = new Promise<void>((res) => {
        resolveFirst = res;
      });

      (prisma.channel.findMany as jest.Mock).mockImplementationOnce(async () => {
        await firstCallBlocker;
        return [];
      });

      // Act: start first call (does not await yet)
      const firstCall = job.execute();

      // Give the first call time to set isRunning = true
      await Promise.resolve();
      await Promise.resolve();

      // Second concurrent call should return early
      const secondResult = await job.execute();

      // Unblock first call
      resolveFirst();
      await firstCall;

      // Assert
      expect(secondResult).toEqual({ synced: 0, failed: 0, notFound: 0, dailyStatsUpdated: 0 });
    });
  });

  it("should skip run when circuit breaker is active", async () => {
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(true);
    const result = await job.execute();

    expect(result).toEqual({ synced: 0, failed: 0, notFound: 0, dailyStatsUpdated: 0 });
    expect(prisma.channel.findMany).not.toHaveBeenCalled();
  });

  // ── Empty channels ────────────────────────────────────────────────────

  describe("when no monitored channels exist", () => {
    it("should return zeros without calling Twitch API", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);

      const result = await job.execute();

      expect(result).toEqual({ synced: 0, failed: 0, notFound: 0, dailyStatsUpdated: 0 });
      expect(unifiedTwitchService.getChannelInfoByIds).not.toHaveBeenCalled();
    });
  });

  // ── Successful sync ───────────────────────────────────────────────────

  describe("when channels exist and Twitch API succeeds", () => {
    it("should increment synced count for each successfully synced channel", async () => {
      const channels = [
        makeChannel({ id: "ch1", channelName: "streamer1", twitchChannelId: "twitch-1" }),
        makeChannel({ id: "ch2", channelName: "streamer2", twitchChannelId: "twitch-2" }),
      ];
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(channels);

      const channelInfoMap = new Map([
        ["twitch-1", { login: "streamer1", isLive: false }],
        ["twitch-2", { login: "streamer2", isLive: false }],
      ]);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(channelInfoMap);

      const result = await job.execute();

      expect(result.synced).toBe(2);
      expect(result.failed).toBe(0);
    });

    it("should handle channel not found in Twitch response (null channelInfo)", async () => {
      const channels = [
        makeChannel({ id: "ch1", channelName: "streamer1", twitchChannelId: "twitch-1" }),
      ];
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(channels);

      // Return empty map so channelInfo is null
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(new Map());

      const result = await job.execute();

      // VU（ERR-2）：查無帳號不算 synced（以前假成功）也不算 failed，另列 notFound
      expect(result.synced).toBe(0);
      expect(result.failed).toBe(0);
      expect(result.notFound).toBe(1);
    });
  });

  // ── Failed sync ───────────────────────────────────────────────────────

  describe("when syncChannelStats throws", () => {
    it("counts whole batch as failed when Twitch API is down and still updates daily stats (VU ERR-2)", async () => {
      const channels = [
        makeChannel({ id: "ch1", channelName: "streamer1", twitchChannelId: "twitch-1" }),
        makeChannel({ id: "ch2", channelName: "streamer2", twitchChannelId: "twitch-2" }),
      ];
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(channels);

      // Twitch 全掛：getChannelInfoByIds throw（helix 嚴格版）
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockRejectedValue(
        new Error("Twitch API error")
      );

      // 一批失敗不中止整輪：整批計 failed、每日統計照跑、不 throw
      const result = await job.execute();
      expect(result.synced).toBe(0);
      expect(result.failed).toBe(2);
      expect(result.notFound).toBe(0);
      expect(prisma.streamSession.findMany).toHaveBeenCalled();

      const entry = getJobStatusSnapshot().find((j) => j.jobName === "channel-stats-sync");
      expect(entry?.lastOutcome).toBe("failure");
      expect(entry?.lastFailed).toBe(2);
      // 不存錯誤 message
      expect(JSON.stringify(entry)).not.toContain("Twitch API error");
    });

    it("should increment failed count when individual channel sync throws inside batch", async () => {
      const channels = [
        makeChannel({ id: "ch1", channelName: "streamer1", twitchChannelId: "twitch-1" }),
      ];
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(channels);

      // getChannelInfoByIds returns a Map that triggers an error inside syncChannelStats
      const infoMap = new Map([["twitch-1", { login: "streamer1", isLive: false }]]);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(infoMap);

      // Force prisma.channel.update (rename path) to throw
      (prisma.channel.update as jest.Mock).mockRejectedValue(new Error("DB write error"));

      // The channel login does NOT match so rename is triggered, which throws
      const infoMapRenamed = new Map([["twitch-1", { login: "renamed-streamer", isLive: false }]]);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(infoMapRenamed);

      const result = await job.execute();

      expect(result.failed).toBe(1);
      expect(result.synced).toBe(0);
    });
  });

  // ── Channel rename path ───────────────────────────────────────────────

  describe("syncChannelStats - channel rename", () => {
    it("should call channel.update when login differs from channelName", async () => {
      const channels = [
        makeChannel({ id: "ch1", channelName: "old-name", twitchChannelId: "twitch-1" }),
      ];
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(channels);

      const infoMap = new Map([["twitch-1", { login: "new-name", isLive: false }]]);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(infoMap);
      (prisma.channel.update as jest.Mock).mockResolvedValue({});

      const result = await job.execute();

      expect(prisma.channel.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "ch1" },
          data: { channelName: "new-name" },
        })
      );
      expect(result.synced).toBe(1);
    });

    // 第 6 輪審查 VC：只改 login 時也要清清單/頻道快取，否則舊帳號名殘留至 TTL
    it("invalidates viewer-channels and channel cache tags after rename", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        makeChannel({ id: "ch1", channelName: "old-name", twitchChannelId: "twitch-1" }),
      ]);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(
        new Map([["twitch-1", { login: "new-name", isLive: false }]])
      );
      (prisma.channel.update as jest.Mock).mockResolvedValue({});

      await job.execute();

      expect(cacheManager.invalidateTag).toHaveBeenCalledWith("viewer:channels");
      expect(cacheManager.invalidateTag).toHaveBeenCalledWith("channel:ch1");
    });

    it("should NOT call channel.update when login matches channelName", async () => {
      const channels = [
        makeChannel({ id: "ch1", channelName: "streamer1", twitchChannelId: "twitch-1" }),
      ];
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(channels);

      const infoMap = new Map([["twitch-1", { login: "streamer1", isLive: false }]]);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(infoMap);

      await job.execute();

      expect(prisma.channel.update).not.toHaveBeenCalled();
      expect(chatListenerManager.stopListening).not.toHaveBeenCalled();
    });

    // 第 6 輪審查 CK：改名後釋放舊名稱的聊天監聽名額
    it("stops listening on the old channel name after rename", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        makeChannel({ id: "ch1", channelName: "old-name", twitchChannelId: "twitch-1" }),
      ]);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(
        new Map([["twitch-1", { login: "new-name", isLive: true }]])
      );
      (prisma.channel.update as jest.Mock).mockResolvedValue({});

      const result = await job.execute();

      expect(chatListenerManager.stopListening).toHaveBeenCalledTimes(1);
      expect(chatListenerManager.stopListening).toHaveBeenCalledWith("old-name");
      expect(result.synced).toBe(1);
    });

    it("does not stop the old listener when the rename write fails", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        makeChannel({ id: "ch1", channelName: "old-name", twitchChannelId: "twitch-1" }),
      ]);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(
        new Map([["twitch-1", { login: "new-name", isLive: true }]])
      );
      (prisma.channel.update as jest.Mock).mockRejectedValue(new Error("DB write error"));

      const result = await job.execute();

      expect(chatListenerManager.stopListening).not.toHaveBeenCalled();
      expect(result.failed).toBe(1);
    });

    it("keeps the rename successful when releasing the old listener fails", async () => {
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([
        makeChannel({ id: "ch1", channelName: "old-name", twitchChannelId: "twitch-1" }),
      ]);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(
        new Map([["twitch-1", { login: "new-name", isLive: true }]])
      );
      (prisma.channel.update as jest.Mock).mockResolvedValue({});
      (chatListenerManager.stopListening as jest.Mock).mockRejectedValueOnce(new Error("leave"));

      const result = await job.execute();

      expect(result.synced).toBe(1);
      expect(result.failed).toBe(0);
    });
  });

  // ── updateDailyStats - overlap aggregation ─────────────────────────

  describe("updateDailyStats - overlap aggregation", () => {
    // 以 UTC 午夜為準的今天/昨天（與實作相同的算法）
    const now = new Date();
    const todayStart = new Date(now);
    todayStart.setUTCHours(0, 0, 0, 0);
    const yesterdayStart = new Date(todayStart);
    yesterdayStart.setUTCDate(yesterdayStart.getUTCDate() - 1);
    const todayKey = todayStart.toISOString().slice(0, 10);
    const yesterdayKey = yesterdayStart.toISOString().slice(0, 10);

    // 跨午夜場：昨天 23:00 → 今天 01:00；今天白天場：10:00 → 11:00
    const crossMidnight = {
      channelId: "ch1",
      startedAt: new Date(yesterdayStart.getTime() + 23 * 60 * 60 * 1000),
      endedAt: new Date(todayStart.getTime() + 1 * 60 * 60 * 1000),
      avgViewers: 100,
      peakViewers: 200,
    };
    const todaySession = {
      channelId: "ch1",
      startedAt: new Date(todayStart.getTime() + 10 * 60 * 60 * 1000),
      endedAt: new Date(todayStart.getTime() + 11 * 60 * 60 * 1000),
      avgViewers: 50,
      peakViewers: 150,
    };

    beforeEach(() => {
      (prisma.streamSession.findMany as jest.Mock).mockImplementation(async (args: any) => {
        // 依查詢的日期（endedAt.gt）回傳該天的 session
        const dayKey = (args.where.endedAt.gt as Date).toISOString().slice(0, 10);
        if (dayKey === yesterdayKey) return [crossMidnight];
        if (dayKey === todayKey) return [crossMidnight, todaySession];
        return [];
      });
    });

    it("counts a cross-midnight session on both days (yesterday backfill)", async () => {
      const channels = [makeChannel()];
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(channels);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(new Map());
      (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);

      const result = await job.execute();

      // 昨天與今天各寫一列（同一頻道）
      expect(prisma.streamSession.findMany).toHaveBeenCalledTimes(2);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
      expect(result.dailyStatsUpdated).toBe(2);
    });

    it("queries overlapping sessions with UTC day boundaries", async () => {
      const channels = [makeChannel()];
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(channels);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(new Map());
      (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);

      await job.execute();

      const calls = (prisma.streamSession.findMany as jest.Mock).mock.calls;
      expect(calls[0][0].where).toEqual({
        startedAt: { lt: todayStart },
        endedAt: { gt: yesterdayStart },
      });
      expect(calls[1][0].where).toEqual({
        startedAt: { lt: new Date(todayStart.getTime() + 24 * 60 * 60 * 1000) },
        endedAt: { gt: todayStart },
      });
    });

    it("should return dailyStatsUpdated: 0 when no sessions exist", async () => {
      const channels = [makeChannel()];
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(channels);
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(new Map());

      (prisma.streamSession.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.$executeRaw as jest.Mock).mockResolvedValue(0);

      const result = await job.execute();

      expect(result.dailyStatsUpdated).toBe(0);
      // No entries, no $executeRaw call
      expect(prisma.$executeRaw).not.toHaveBeenCalled();
    });
  });

  // ── aggregateSessionsForDay (pure function) ──────────────────────────

  describe("aggregateSessionsForDay", () => {
    const dayStart = new Date("2026-02-26T00:00:00.000Z");
    const prevDayStart = new Date("2026-02-25T00:00:00.000Z");

    it("splits a cross-midnight session across the day boundary", () => {
      const session = {
        channelId: "ch1",
        startedAt: new Date("2026-02-25T23:00:00.000Z"),
        endedAt: new Date("2026-02-26T01:00:00.000Z"),
        avgViewers: 100,
        peakViewers: 200,
      };

      const prevDay = __channelStatsTestables.aggregateSessionsForDay([session], prevDayStart);
      expect(prevDay.get("ch1")).toEqual({
        streamSeconds: 3600,
        avgViewersSum: 100,
        peakViewers: 200,
        count: 1,
      });

      const nextDay = __channelStatsTestables.aggregateSessionsForDay([session], dayStart);
      expect(nextDay.get("ch1")).toEqual({
        streamSeconds: 3600,
        avgViewersSum: 100,
        peakViewers: 200,
        count: 1,
      });
    });

    it("excludes a session ending exactly at midnight from the next day", () => {
      const session = {
        channelId: "ch1",
        startedAt: new Date("2026-02-25T22:00:00.000Z"),
        endedAt: new Date("2026-02-26T00:00:00.000Z"),
        avgViewers: 100,
        peakViewers: 200,
      };

      const nextDay = __channelStatsTestables.aggregateSessionsForDay([session], dayStart);
      expect(nextDay.size).toBe(0);
    });

    it("excludes live sessions (endedAt null)", () => {
      const session = {
        channelId: "ch1",
        startedAt: new Date("2026-02-26T10:00:00.000Z"),
        endedAt: null,
        avgViewers: 100,
        peakViewers: 200,
      };

      const result = __channelStatsTestables.aggregateSessionsForDay([session], dayStart);
      expect(result.size).toBe(0);
    });

    it("handles sessions with null viewer counts gracefully", () => {
      const session = {
        channelId: "ch1",
        startedAt: new Date("2026-02-26T10:00:00.000Z"),
        endedAt: new Date("2026-02-26T11:00:00.000Z"),
        avgViewers: null,
        peakViewers: null,
      };

      const result = __channelStatsTestables.aggregateSessionsForDay([session], dayStart);
      expect(result.get("ch1")).toEqual({
        streamSeconds: 3600,
        avgViewersSum: 0,
        peakViewers: 0,
        count: 1,
      });
    });
  });

  // ── Error path in execute ─────────────────────────────────────────────

  describe("execute error handling", () => {
    it("should re-throw errors and log them", async () => {
      (prisma.channel.findMany as jest.Mock).mockRejectedValue(new Error("DB unavailable"));

      await expect(job.execute()).rejects.toThrow("DB unavailable");
      const { logger } = jest.requireMock("../../utils/logger");
      expect(logger.error).toHaveBeenCalledWith(
        "ChannelStatsSync",
        "頻道統計同步任務執行失敗",
        expect.any(Error)
      );
    });

    it("should reset isRunning to false even after error", async () => {
      (prisma.channel.findMany as jest.Mock).mockRejectedValue(new Error("DB error"));

      await expect(job.execute()).rejects.toThrow();

      // After error, isRunning should be false so next call can proceed
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
      const result = await job.execute();
      expect(result).toEqual({ synced: 0, failed: 0, notFound: 0, dailyStatsUpdated: 0 });
    });
  });

  // ── Batch processing ──────────────────────────────────────────────────

  describe("batch processing", () => {
    it("should process channels in batches of 20", async () => {
      // Create 25 channels to trigger two batches
      const channels = Array.from({ length: 25 }, (_, i) =>
        makeChannel({ id: `ch${i}`, channelName: `streamer${i}`, twitchChannelId: `twitch-${i}` })
      );
      (prisma.channel.findMany as jest.Mock).mockResolvedValue(channels);

      const infoMap = new Map(
        channels.map((c) => [c.twitchChannelId, { login: c.channelName, isLive: false }])
      );
      (unifiedTwitchService.getChannelInfoByIds as jest.Mock).mockResolvedValue(infoMap);

      const result = await job.execute();

      // Two batches of getChannelInfoByIds calls
      expect(unifiedTwitchService.getChannelInfoByIds).toHaveBeenCalledTimes(2);
      expect(result.synced).toBe(25);
    });
  });

  // ── start() ───────────────────────────────────────────────────────────

  describe("start()", () => {
    it("should schedule the cron job", async () => {
      job.start();
      expect(cron.schedule).toHaveBeenCalled();
    });
  });
});
