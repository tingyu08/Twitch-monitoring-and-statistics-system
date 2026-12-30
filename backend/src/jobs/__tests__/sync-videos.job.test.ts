/**
 * Tests for syncVideosJob
 * Covers: cron schedule, isRunning guard, streamer sync, viewer channel sync,
 *         error handling, pagination, timeout guard
 */

// ── Mocks ──────────────────────────────────────────────────────────────────

jest.mock("node-cron", () => ({
  __esModule: true,
  default: {
    schedule: jest.fn().mockReturnValue({ stop: jest.fn() }),
  },
  schedule: jest.fn().mockReturnValue({ stop: jest.fn() }),
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    streamer: { findMany: jest.fn() },
    channel: { findMany: jest.fn() },
    systemSetting: { findUnique: jest.fn(), upsert: jest.fn(), deleteMany: jest.fn() },
  },
}));

jest.mock("../../services/twitch-video.service", () => ({
  twurpleVideoService: {
    syncVideos: jest.fn(),
    syncClips: jest.fn(),
    syncViewerVideos: jest.fn(),
    syncViewerClips: jest.fn(),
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

jest.mock("../../utils/memory-thresholds", () => ({
  MEMORY_THRESHOLDS: { MAX_MB: 9999 }, // effectively unlimited – skips memory-pressure logic
}));

// 未設 MEMORY_MAX_MB 時門檻來自 heap_size_limit 比例
jest.mock("../../utils/memory-monitor", () => ({
  resolveHeapThresholdsMB: jest.fn(() => ({ warningMB: 9999, criticalMB: 9999 })),
}));

jest.mock("../../utils/job-circuit-breaker", () => ({
  shouldSkipForCircuitBreaker: jest.fn().mockReturnValue(false),
  recordJobSuccess: jest.fn(),
  recordJobFailure: jest.fn(),
}));

jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn: () => unknown) => fn()),
}));

// ── Imports (after mocks) ──────────────────────────────────────────────────

import cron from "node-cron";
import { prisma } from "../../db/prisma";
import { twurpleVideoService } from "../../services/twitch-video.service";
import { logger } from "../../utils/logger";
import { shouldSkipForCircuitBreaker } from "../../utils/job-circuit-breaker";
import { retryDatabaseOperation } from "../../utils/db-retry";

// import 不再啟動 cron，呼叫工廠函式才註冊 handler
import { resolveSyncVideosMaxMemoryMB, startSyncVideosJob } from "../sync-videos.job";
import { resolveHeapThresholdsMB } from "../../utils/memory-monitor";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

startSyncVideosJob();

// ── Capture the cron handler and expression before resetAllMocks wipes mock.calls ─────

let jobHandler: () => Promise<void>;
let capturedCronExpression: string;

beforeAll(() => {
  const mockSchedule = cron.schedule as jest.Mock;
  capturedCronExpression = mockSchedule.mock.calls[0][0] as string;
  jobHandler = mockSchedule.mock.calls[0][1] as () => Promise<void>;
});

// ── Helpers ────────────────────────────────────────────────────────────────

/** Run the job handler and drain all fake timers so setTimeout delays are instant */
async function run(): Promise<void> {
  const p = jobHandler();
  await jest.runAllTimersAsync();
  await p;
}

function makeStreamer(id: string) {
  return { id, twitchUserId: `twitch-${id}`, displayName: `Streamer ${id}` };
}

function makeChannel(id: string) {
  return { id, twitchChannelId: `ch-twitch-${id}`, channelName: `channel-${id}` };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("syncVideosJob", () => {
  beforeEach(() => {
    // resetAllMocks clears mockResolvedValueOnce queues to prevent test pollution
    jest.resetAllMocks();
    resetJobStatusForTests();
    jest.useFakeTimers();

    // Default: empty results so handler exits quickly
    (prisma.streamer.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    (prisma["systemSetting"].findUnique as jest.Mock).mockResolvedValue(null);
    (prisma["systemSetting"].upsert as jest.Mock).mockResolvedValue({});
    (prisma["systemSetting"].deleteMany as jest.Mock).mockResolvedValue({ count: 1 });
    (twurpleVideoService.syncVideos as jest.Mock).mockResolvedValue(undefined);
    (twurpleVideoService.syncClips as jest.Mock).mockResolvedValue(undefined);
    (twurpleVideoService.syncViewerVideos as jest.Mock).mockResolvedValue(undefined);
    (twurpleVideoService.syncViewerClips as jest.Mock).mockResolvedValue(undefined);
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);
    (retryDatabaseOperation as jest.Mock).mockImplementation((fn: () => unknown) => fn());
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // ── cron schedule ──────────────────────────────────────────────────────

  it("schedules cron with expression '0 0 */6 * * *'", () => {
    // capturedCronExpression is saved in beforeAll before resetAllMocks clears mock.calls
    expect(capturedCronExpression).toBe("0 0 */6 * * *");
  });

  // ── isRunning guard ────────────────────────────────────────────────────

  it("skips second invocation when job is already running", async () => {
    // Call handler twice without awaiting – second call sees isRunning=true
    // because isRunning is set synchronously before the first await in the handler
    const first = jobHandler();
    const second = jobHandler();

    await jest.runAllTimersAsync();
    await Promise.all([first, second]);

    expect(logger.warn).toHaveBeenCalledWith("Jobs", "Sync Videos Job 正在執行中，跳過此次排程");
  });

  it("skips execution when circuit breaker is active", async () => {
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(true);

    await run();

    expect(prisma.streamer.findMany).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith("Jobs", expect.stringContaining("circuit breaker"));
  });

  // ── No streamers / no channels ─────────────────────────────────────────

  it("does not call syncVideos or syncClips when no streamers found", async () => {
    await run();

    expect(twurpleVideoService.syncVideos).not.toHaveBeenCalled();
    expect(twurpleVideoService.syncClips).not.toHaveBeenCalled();
  });

  it("does not call syncViewerVideos when no followed channels found", async () => {
    await run();

    expect(twurpleVideoService.syncViewerVideos).not.toHaveBeenCalled();
    expect(twurpleVideoService.syncViewerClips).not.toHaveBeenCalled();
  });

  // ── Streamer sync loop ─────────────────────────────────────────────────

  it("calls syncVideos and syncClips for each streamer", async () => {
    const streamers = [makeStreamer("s1"), makeStreamer("s2")];
    // 2 < ENTITY_QUERY_BATCH_SIZE(200) → loop breaks after first page, no second query needed
    (prisma.streamer.findMany as jest.Mock).mockResolvedValueOnce(streamers);

    await run();

    expect(twurpleVideoService.syncVideos).toHaveBeenCalledTimes(2);
    expect(twurpleVideoService.syncClips).toHaveBeenCalledTimes(2);
    expect(twurpleVideoService.syncVideos).toHaveBeenCalledWith("twitch-s1", "s1");
    expect(twurpleVideoService.syncVideos).toHaveBeenCalledWith("twitch-s2", "s2");
    expect(prisma.streamer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          twitchUserId: { not: "" },
          twitchTokens: {
            some: {
              ownerType: "streamer",
            },
          },
        },
      })
    );
  });

  it("skips streamers with empty twitchUserId", async () => {
    const streamers = [{ id: "s1", twitchUserId: "", displayName: "NoId" }, makeStreamer("s2")];
    (prisma.streamer.findMany as jest.Mock).mockResolvedValueOnce(streamers);

    await run();

    expect(twurpleVideoService.syncVideos).toHaveBeenCalledTimes(1);
    expect(twurpleVideoService.syncVideos).toHaveBeenCalledWith("twitch-s2", "s2");
  });

  it("logs error and continues when syncVideos throws for one streamer", async () => {
    const streamers = [makeStreamer("s1"), makeStreamer("s2")];
    (prisma.streamer.findMany as jest.Mock).mockResolvedValueOnce(streamers);
    (twurpleVideoService.syncVideos as jest.Mock)
      .mockRejectedValueOnce(new Error("API error"))
      .mockResolvedValue(undefined);

    await run();

    expect(logger.error).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("同步影片失敗"),
      expect.any(Error)
    );
    // s2 should still be processed despite s1 failing
    expect(twurpleVideoService.syncVideos).toHaveBeenCalledWith("twitch-s2", "s2");
    // error log 不得帶 displayName 明文
    const errorMessage = (logger.error as jest.Mock).mock.calls[0][1] as string;
    expect(errorMessage).not.toContain("Streamer s1");
    expect(errorMessage).toMatch(/streamer=[0-9a-f]{10}/);
  });

  // ── Viewer channel sync loop ───────────────────────────────────────────

  it("calls syncViewerVideos and syncViewerClips for each followed channel", async () => {
    const channels = [makeChannel("c1"), makeChannel("c2")];
    // 2 < BATCH_SIZE(20) → loop breaks after first page
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce(channels);

    await run();

    expect(twurpleVideoService.syncViewerVideos).toHaveBeenCalledTimes(2);
    expect(twurpleVideoService.syncViewerClips).toHaveBeenCalledTimes(2);
    expect(twurpleVideoService.syncViewerVideos).toHaveBeenCalledWith("c1", "ch-twitch-c1");
  });

  // 只看追蹤的話，退追但仍在看的頻道影片會停在退追前；換頁時條件
  // 也必須保留，否則第二頁起會抓到所有頻道
  it("selects followed channels plus watched channels whose account still exists", async () => {
    const listed = {
      twitchChannelId: { not: "" },
      OR: [
        { userFollows: { some: {} } },
        { streamerId: { not: null }, viewerLifetimeStats: { some: {} } },
      ],
    };
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce(
      Array.from({ length: 20 }, (_, i) => makeChannel(`c${i}`))
    );

    await run();

    expect(prisma.channel.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ where: listed })
    );
    expect(prisma.channel.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ where: { ...listed, id: { gt: "c19" } } })
    );
  });

  it("skips channels with empty twitchChannelId", async () => {
    const channels = [{ id: "c1", twitchChannelId: "", channelName: "NoId" }, makeChannel("c2")];
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce(channels);

    await run();

    expect(twurpleVideoService.syncViewerVideos).toHaveBeenCalledTimes(1);
    expect(twurpleVideoService.syncViewerVideos).toHaveBeenCalledWith("c2", "ch-twitch-c2");
  });

  it("logs error and continues when syncViewerVideos throws", async () => {
    const channels = [makeChannel("c1"), makeChannel("c2")];
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce(channels);
    (twurpleVideoService.syncViewerVideos as jest.Mock)
      .mockRejectedValueOnce(new Error("viewer sync error"))
      .mockResolvedValue(undefined);

    await run();

    expect(logger.error).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("同步觀眾影片失敗"),
      expect.any(Error)
    );
    expect(twurpleVideoService.syncViewerVideos).toHaveBeenCalledWith("c2", "ch-twitch-c2");
  });

  // 影片失敗時剪輯仍要同步，該頻道計 failed 不算成功
  it("still syncs clips when viewer videos fail and counts the channel as failed", async () => {
    const channels = [makeChannel("c1")];
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce(channels);
    (twurpleVideoService.syncViewerVideos as jest.Mock).mockRejectedValueOnce(
      new Error("videos down")
    );

    await run();

    expect(twurpleVideoService.syncViewerClips).toHaveBeenCalledWith("c1", "ch-twitch-c1");
    const entry = getJobStatusSnapshot().find((j) => j.jobName === "sync-videos");
    expect(entry?.lastOutcome).toBe("failure");
    expect(entry?.lastFailed).toBe(1);
    expect(entry?.lastSucceeded).toBe(0);
  });

  it("still syncs clips when streamer videos fail", async () => {
    (prisma.streamer.findMany as jest.Mock).mockResolvedValueOnce([makeStreamer("s1")]);
    (twurpleVideoService.syncVideos as jest.Mock).mockRejectedValueOnce(new Error("videos down"));

    await run();

    expect(twurpleVideoService.syncClips).toHaveBeenCalledWith("twitch-s1", "s1");
    const entry = getJobStatusSnapshot().find((j) => j.jobName === "sync-videos");
    expect(entry?.lastFailed).toBe(1);
  });

  // 記憶體保護整輪跳過不可顯示成功
  it("records partial when memory guard skips all batches", async () => {
    const realUsage = process.memoryUsage();
    const usageSpy = jest.spyOn(process, "memoryUsage").mockReturnValue({
      ...realUsage,
      heapUsed: 20000 * 1024 * 1024, // 超過測試門檻 9999MB
    });
    (prisma.streamer.findMany as jest.Mock).mockResolvedValueOnce([makeStreamer("s1")]);
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([makeChannel("c1")]);

    try {
      await run();
    } finally {
      usageSpy.mockRestore();
    }

    expect(twurpleVideoService.syncVideos).not.toHaveBeenCalled();
    expect(twurpleVideoService.syncViewerVideos).not.toHaveBeenCalled();
    const entry = getJobStatusSnapshot().find((j) => j.jobName === "sync-videos");
    expect(entry?.lastOutcome).toBe("partial");
    expect(entry?.lastSkipped).toBe(2);
  });

  // ── Pagination ─────────────────────────────────────────────────────────

  it("paginates streamers when first page is full (ENTITY_QUERY_BATCH_SIZE=200)", async () => {
    const page1 = Array.from({ length: 200 }, (_, i) => makeStreamer(`s${i}`));
    const page2 = [makeStreamer("s200")];

    (prisma.streamer.findMany as jest.Mock)
      .mockResolvedValueOnce(page1)
      .mockResolvedValueOnce(page2);

    await run();

    expect(prisma.streamer.findMany).toHaveBeenCalledTimes(2);
    // Second call should use cursor from last item of page1
    expect(prisma.streamer.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ where: expect.objectContaining({ id: { gt: "s199" } }) })
    );
  });

  it("paginates viewer channels when batch is full (BATCH_SIZE=20)", async () => {
    const page1 = Array.from({ length: 20 }, (_, i) => makeChannel(`c${i}`));
    const page2 = [makeChannel("c20")];

    (prisma.channel.findMany as jest.Mock)
      .mockResolvedValueOnce(page1)
      .mockResolvedValueOnce(page2);

    await run();

    expect(prisma.channel.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.channel.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ where: expect.objectContaining({ id: { gt: "c19" } }) })
    );
  });

  // ── Top-level error handling ───────────────────────────────────────────

  it("logs top-level error when streamer.findMany throws unexpectedly", async () => {
    (prisma.streamer.findMany as jest.Mock).mockRejectedValueOnce(new Error("DB error"));

    await run();

    expect(logger.error).toHaveBeenCalledWith(
      "Jobs",
      "Sync Videos Job 執行失敗",
      expect.any(Error)
    );
  });

  it("logs completion summary with counts after a successful run", async () => {
    const streamers = [makeStreamer("s1")];
    (prisma.streamer.findMany as jest.Mock)
      .mockResolvedValueOnce(streamers)
      .mockResolvedValueOnce([]);

    await run();

    expect(logger.info).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("Sync Videos Job 完成")
    );
  });

  // ── Timeout guard ──────────────────────────────────────────────────────

  it("stops processing when job timeout is triggered", async () => {
    // Return a full page so the loop continues; advance time to trigger timeout
    let firstCall = true;
    (prisma.streamer.findMany as jest.Mock).mockImplementation(async () => {
      if (firstCall) {
        firstCall = false;
        // Advance fake timers past JOB_TIMEOUT_MS (90 min)
        jest.advanceTimersByTime(90 * 60 * 1000 + 1);
        return Array.from({ length: 200 }, (_, i) => makeStreamer(`s${i}`));
      }
      return [];
    });

    await run();

    expect(logger.warn).toHaveBeenCalledWith("Jobs", expect.stringContaining("已達超時上限"));
  });
  // 續跑 checkpoint
  describe("checkpoint resume (AEK)", () => {
    const systemSetting = () => prisma["systemSetting"];

    it("resumes streamer phase from saved cursor and clears it on completion", async () => {
      (systemSetting().findUnique as jest.Mock).mockImplementation(
        async ({ where }: { where: { key: string } }) =>
          where.key === "sync_videos_streamer_cursor" ? { value: "s50" } : null
      );
      (prisma.streamer.findMany as jest.Mock).mockResolvedValueOnce([makeStreamer("s51")]);

      await run();

      expect(prisma.streamer.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: { gt: "s50" } }),
        })
      );
      expect(twurpleVideoService.syncVideos).toHaveBeenCalledWith("twitch-s51", "s51");
      // 完整跑完清 cursor，下輪從頭
      expect(systemSetting().deleteMany).toHaveBeenCalledWith({
        where: { key: "sync_videos_streamer_cursor" },
      });
    });

    it("wraps to the beginning in the same run when resume cursor is past the end", async () => {
      (systemSetting().findUnique as jest.Mock).mockImplementation(
        async ({ where }: { where: { key: string } }) =>
          where.key === "sync_videos_streamer_cursor" ? { value: "zzz" } : null
      );
      (prisma.streamer.findMany as jest.Mock)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([makeStreamer("s1")]);

      await run();

      expect(prisma.streamer.findMany).toHaveBeenCalledTimes(2);
      expect(twurpleVideoService.syncVideos).toHaveBeenCalledWith("twitch-s1", "s1");
    });

    it("checkpoint read failure runs from the beginning and does not write that key", async () => {
      (systemSetting().findUnique as jest.Mock).mockRejectedValue(new Error("db down"));
      (prisma.streamer.findMany as jest.Mock).mockResolvedValueOnce([makeStreamer("s1")]);

      await run();

      expect(twurpleVideoService.syncVideos).toHaveBeenCalledWith("twitch-s1", "s1");
      expect(systemSetting().upsert).not.toHaveBeenCalled();
      expect(systemSetting().deleteMany).not.toHaveBeenCalled();
    });
  });
});

// 批次之間不再無條件 full GC，只在 heap 超門檻時觸發
describe("syncVideosJob GC only above memory threshold", () => {
  const originalGc = global.gc;
  let gcMock: jest.Mock;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.useFakeTimers();
    gcMock = jest.fn();
    global.gc = gcMock as unknown as typeof global.gc;

    (twurpleVideoService.syncVideos as jest.Mock).mockResolvedValue(undefined);
    (twurpleVideoService.syncClips as jest.Mock).mockResolvedValue(undefined);
    (twurpleVideoService.syncViewerVideos as jest.Mock).mockResolvedValue(undefined);
    (twurpleVideoService.syncViewerClips as jest.Mock).mockResolvedValue(undefined);
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);
    (retryDatabaseOperation as jest.Mock).mockImplementation((fn: () => unknown) => fn());
    // 25 個實況主 → 2 批；21 個觀眾頻道 → 2 頁（第一頁滿 20）
    (prisma.streamer.findMany as jest.Mock).mockResolvedValueOnce(
      Array.from({ length: 25 }, (_, i) => makeStreamer(`s${i}`))
    );
    (prisma.channel.findMany as jest.Mock)
      .mockResolvedValueOnce(Array.from({ length: 20 }, (_, i) => makeChannel(`c${i}`)))
      .mockResolvedValueOnce([makeChannel("c20")]);
  });

  afterEach(() => {
    global.gc = originalGc;
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("does not force GC between batches when heap is below the threshold", async () => {
    await run();

    expect(twurpleVideoService.syncVideos).toHaveBeenCalledTimes(25);
    expect(twurpleVideoService.syncViewerVideos).toHaveBeenCalledTimes(21);
    expect(gcMock).not.toHaveBeenCalled();
  });

  it("still triggers GC when heap exceeds the threshold", async () => {
    const realUsage = process.memoryUsage();
    jest.spyOn(process, "memoryUsage").mockReturnValue({
      ...realUsage,
      heapUsed: 20000 * 1024 * 1024, // 超過測試門檻 9999MB
    });

    await run();

    expect(gcMock).toHaveBeenCalled();
  });
});

// 記憶體門檻改與 memoryMonitor 共用 heap_size_limit 比例
describe("resolveSyncVideosMaxMemoryMB", () => {
  const originalEnv = process.env.MEMORY_MAX_MB;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.MEMORY_MAX_MB;
    } else {
      process.env.MEMORY_MAX_MB = originalEnv;
    }
  });

  it("uses the heap_size_limit-based warning threshold when MEMORY_MAX_MB is unset", () => {
    delete process.env.MEMORY_MAX_MB;
    (resolveHeapThresholdsMB as jest.Mock).mockReturnValue({ warningMB: 368, criticalMB: 414 });

    expect(resolveSyncVideosMaxMemoryMB()).toBe(368);
  });

  it("keeps the explicit MEMORY_MAX_MB override", () => {
    process.env.MEMORY_MAX_MB = "300";
    (resolveHeapThresholdsMB as jest.Mock).mockReturnValue({ warningMB: 368, criticalMB: 414 });

    // MEMORY_THRESHOLDS is mocked to MAX_MB 9999 in this file
    expect(resolveSyncVideosMaxMemoryMB()).toBe(9999);
  });
});
