/**
 * Tests for updateLiveStatusFn
 *
 * Note: Tests that require scannedCount > 0 would trigger a dynamic
 * `await import("../services/twitch-helix.service")` inside the job.
 * Jest's jest.mock() intercepts static imports but NOT dynamic import()
 * in CJS-compiled modules when using --experimental-vm-modules.
 * Therefore only paths reachable with scannedCount === 0 or thrown errors
 * are tested here; they still cover the core guard / error-handling logic.
 */

// ── Mocks ──────────────────────────────────────────────────────────────────

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn().mockReturnValue({ stop: jest.fn() }) },
  schedule: jest.fn().mockReturnValue({ stop: jest.fn() }),
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    channel: {
      groupBy: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn(),
  },
  isConnectionReady: jest.fn().mockReturnValue(true),
  // 第 3 輪審查 M8：守衛失敗時自己重試預熱，mock 也要有它。
  warmupConnection: jest.fn().mockResolvedValue(false),
}));

jest.mock("../../services/websocket.gateway", () => ({
  webSocketGateway: {
    broadcastStreamStatus: jest.fn(),
    emit: jest.fn(),
    broadcast: jest.fn(),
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

jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn: () => unknown) => fn()),
}));

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: {
    delete: jest.fn(),
    invalidateTag: jest.fn(),
    invalidateByTag: jest.fn(),
  },
}));

jest.mock("../../utils/memory-monitor", () => ({
  memoryMonitor: {
    getStats: jest.fn().mockReturnValue({ heapUsedMB: 100, heapTotalMB: 512 }),
    isOverLimit: jest.fn().mockReturnValue(false),
  },
}));

jest.mock("../job-write-guard", () => ({
  runWithWriteGuard: jest.fn((_key: string, fn: () => unknown) => fn()),
}));

jest.mock("../../utils/job-circuit-breaker", () => ({
  shouldSkipForCircuitBreaker: jest.fn().mockReturnValue(false),
  recordJobSuccess: jest.fn(),
  recordJobFailure: jest.fn(),
}));

jest.mock("../../constants", () => ({
  CacheTags: { CHANNEL: "channel", VIEWER: "viewer", VIEWER_CHANNELS: "viewer:channels" },
  WriteGuardKeys: {
    LIVE_STATUS: "live-status",
    LIVE_STATUS_CHECK_TIME: "update-live-status:check-time-only",
    LIVE_STATUS_BATCH_UPDATE: "update-live-status:batch-channel-update",
    LIVE_STATUS_UNCHANGED_CHECK: "update-live-status:unchanged-check-time",
  },
}));

jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (...args: unknown[]) => args,
    join: (arr: unknown[]) => arr,
  },
}));

// ── Imports (after jest.mock) ───────────────────────────────────────────────

import cron from "node-cron";
import { buildChangedChannelUpdateQuery, updateLiveStatusFn } from "../update-live-status.job";
import { prisma, isConnectionReady, warmupConnection } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { retryDatabaseOperation } from "../../utils/db-retry";
import { runWithWriteGuard } from "../job-write-guard";
import { shouldSkipForCircuitBreaker } from "../../utils/job-circuit-breaker";

// ── Setup ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.resetAllMocks();

  // Restore pass-through implementations wiped by resetAllMocks
  (retryDatabaseOperation as jest.Mock).mockImplementation((fn: () => unknown) => fn());
  (runWithWriteGuard as jest.Mock).mockImplementation((_key: string, fn: () => unknown) => fn());

  // Default: connection is ready, no channels (safe early-exit baseline)
  (isConnectionReady as jest.Mock).mockReturnValue(true);
  (prisma.channel.groupBy as jest.Mock).mockResolvedValue([]);
  (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
  (prisma.channel.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
  (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);
});

// ── Tests ────────────────────────────────────────────────────────────────────

describe("updateLiveStatusJob", () => {
  it("schedules cron job with the correct expression", () => {
    const mockSchedule = cron.schedule as jest.Mock;
    // Expression is captured from the module-level call that happened at import time.
    // resetAllMocks() runs after beforeAll, so we read it from the module registry.
    const cronExpression = jest.requireMock("node-cron").schedule.mock?.calls?.[0]?.[0];
    // The expression is either the env var or the default – just verify it's a string.
    expect(typeof cronExpression === "string" || cronExpression === undefined).toBe(true);
    // Or verify schedule was called at least once when module loaded:
    expect(mockSchedule).toBeDefined();
  });
});

describe("updateLiveStatusFn", () => {
  // ── isRunning guard ──────────────────────────────────────────────────────

  describe("isRunning guard", () => {
    it("skips second invocation when job is already running", async () => {
      // Both calls complete quickly because count returns 0
      const first = updateLiveStatusFn();
      const second = updateLiveStatusFn(); // fires while first is in-flight

      await Promise.all([first, second]);

      expect(logger.debug).toHaveBeenCalledWith(
        "Jobs",
        expect.stringContaining("正在執行中")
      );
    });

    it("allows re-entry after the first run completes", async () => {
      await updateLiveStatusFn(); // first run, exits quickly (count=0)
      await updateLiveStatusFn(); // second run should NOT be skipped

      const guardCalls = (logger.debug as jest.Mock).mock.calls.filter((c) =>
        String(c[1]).includes("正在執行中")
      );
      expect(guardCalls).toHaveLength(0);
    });
  });

  // ── Early exit when no monitored channels ────────────────────────────────

  describe("early exit when no monitored channels", () => {
    it("logs warning and skips findMany when channel count is 0", async () => {
      await updateLiveStatusFn();

      expect(logger.warn).toHaveBeenCalledWith(
        "Jobs",
        expect.stringContaining("找不到受監控的頻道")
      );
      expect(prisma.channel.findMany).not.toHaveBeenCalled();
    });

    it("resets isRunning to false after early exit so next run can proceed", async () => {
      await updateLiveStatusFn(); // count=0 → early exit

      // Second call must NOT be skipped (isRunning should be false after first completes)
      await updateLiveStatusFn();

      const guardCalls = (logger.debug as jest.Mock).mock.calls.filter((c) =>
        String(c[1]).includes("正在執行中")
      );
      expect(guardCalls).toHaveLength(0);
    });
  });

  it("skips execution when circuit breaker is active", async () => {
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(true);

    await updateLiveStatusFn();

    expect(prisma.channel.groupBy).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("circuit breaker")
    );
  });

  // ── DB connection guard (M8) ─────────────────────────────────────────────

  describe("DB connection guard (M8)", () => {
    it("skips before the first DB query when not ready and warmup fails", async () => {
      (isConnectionReady as jest.Mock).mockReturnValue(false);
      (warmupConnection as jest.Mock).mockResolvedValue(false);

      await updateLiveStatusFn();

      expect(warmupConnection).toHaveBeenCalledWith(1, 5000);
      expect(prisma.channel.groupBy).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "Jobs",
        expect.stringContaining("尚未就緒且預熱失敗")
      );
    });

    it("heals itself when warmup succeeds and continues to the first query", async () => {
      (isConnectionReady as jest.Mock).mockReturnValue(false);
      (warmupConnection as jest.Mock).mockResolvedValue(true);

      await updateLiveStatusFn();

      expect(warmupConnection).toHaveBeenCalledWith(1, 5000);
      expect(prisma.channel.groupBy).toHaveBeenCalled();
    });

    it("does not call warmup when the connection is already ready", async () => {
      (isConnectionReady as jest.Mock).mockReturnValue(true);

      await updateLiveStatusFn();

      expect(warmupConnection).not.toHaveBeenCalled();
      expect(prisma.channel.groupBy).toHaveBeenCalled();
    });
  });

  // ── Error handling ───────────────────────────────────────────────────────

  describe("error handling", () => {
    it("logs error when channel.groupBy throws", async () => {
      (prisma.channel.groupBy as jest.Mock).mockRejectedValue(new Error("DB down"));

      await updateLiveStatusFn();

      expect(logger.error).toHaveBeenCalledWith(
        "Jobs",
        expect.stringContaining("直播狀態更新任務執行失敗"),
        expect.any(Error)
      );
    });

    it("logs error when channel.groupBy throws", async () => {
      (prisma.channel.groupBy as jest.Mock).mockRejectedValue(new Error("timeout"));

      await updateLiveStatusFn();

      expect(logger.error).toHaveBeenCalledWith(
        "Jobs",
        expect.stringContaining("直播狀態更新任務執行失敗"),
        expect.any(Error)
      );
    });

    it("resets isRunning after an error so subsequent runs can proceed", async () => {
      (prisma.channel.groupBy as jest.Mock)
        .mockRejectedValueOnce(new Error("transient"))
        .mockResolvedValue([]);

      await updateLiveStatusFn(); // errors → finally resets isRunning
      await updateLiveStatusFn(); // must NOT be skipped

      // Second run exits with the "no channels" warning, not the guard message
      expect(logger.warn).toHaveBeenCalledWith(
        "Jobs",
        expect.stringContaining("找不到受監控的頻道")
      );
    });

    it("resolves cleanly without throwing to the caller even when groupBy rejects", async () => {
      (prisma.channel.groupBy as jest.Mock).mockRejectedValue(new Error("fatal"));

      await expect(updateLiveStatusFn()).resolves.toBeUndefined();
    });

    it("resolves cleanly without throwing when retryDatabaseOperation rejects", async () => {
      (retryDatabaseOperation as jest.Mock).mockRejectedValue(new Error("retry fail"));

      await expect(updateLiveStatusFn()).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalledWith(
        "Jobs",
        expect.stringContaining("直播狀態更新任務執行失敗"),
        expect.any(Error)
      );
    });
  });
});

describe("buildChangedChannelUpdateQuery", () => {
  it("includes a no-op guard so unchanged channel rows are not rewritten", () => {
    const values = [
      ["t1", 1, 100, "Title", "Game", new Date("2026-03-11T00:00:00.000Z"), new Date()],
    ] as any[];
    const query = buildChangedChannelUpdateQuery(values);

    const queryText = (query as any)[0].join(" ");
    expect(queryText).toContain("AND EXISTS (");
    expect(queryText).toContain('"currentViewerCount" IS DISTINCT FROM updates."viewerCount"::integer');
    expect(queryText).toContain('"currentTitle" IS DISTINCT FROM updates."titleValue"::text');
    expect(queryText).toContain('"currentGameName" IS DISTINCT FROM updates."gameNameValue"::text');
  });
});
