/**
 * Tests for updateLiveStatusFn
 *
 * Note: paths with scannedCount > 0 trigger a dynamic
 * `await import("../services/twitch-helix.service")` inside the job.
 * Under `npm test` (--experimental-vm-modules) that import goes through the ESM
 * loader and jest.mock() cannot intercept it, so the twitch-helix mock below is
 * registered with both jest.mock() and jest.unstable_mockModule()
 * (the channels_list invalidation tests below depend on this).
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
  // 守衛失敗時自己重試預熱，mock 也要有它。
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

jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((_key: string, fn: () => unknown) => fn()),
}));

jest.mock("../../utils/job-circuit-breaker", () => ({
  shouldSkipForCircuitBreaker: jest.fn().mockReturnValue(false),
  recordJobSuccess: jest.fn(),
  recordJobFailure: jest.fn(),
}));

jest.mock("../../constants", () => ({
  CacheTags: {
    CHANNEL: "channel",
    VIEWER: "viewer",
    VIEWER_CHANNELS: "viewer:channels",
    LIVE_CHANNELS_SNAPSHOT: "channels:live-snapshot",
  },
  WriteGuardKeys: {
    LIVE_STATUS: "live-status",
    LIVE_STATUS_CHECK_TIME: "update-live-status:check-time-only",
    LIVE_STATUS_BATCH_UPDATE: "update-live-status:batch-channel-update",
    LIVE_STATUS_UNCHANGED_CHECK: "update-live-status:unchanged-check-time",
  },
}));

// job 內以 `await import()` 動態載入。npm test 帶
// --experimental-vm-modules，動態 import 走 ESM loader，jest.mock 攔不到，
// 要用 unstable_mockModule；直接跑 jest（無 vm-modules）時則走 CJS require，
// 由 jest.mock 攔截。兩者都註冊，兩種跑法都能測完整一輪的快取失效行為。
const mockGetStreamsByUserIdsStrict = jest.fn();
const mockTwitchHelixModule = () => ({
  twurpleHelixService: {
    getStreamsByUserIdsStrict: (...args: unknown[]) => mockGetStreamsByUserIdsStrict(...args),
  },
});
jest.mock("../../services/twitch-helix.service", () => mockTwitchHelixModule());
if (typeof jest.unstable_mockModule === "function") {
  jest.unstable_mockModule("../../services/twitch-helix.service", mockTwitchHelixModule);
}

jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (...args: unknown[]) => args,
    join: (arr: unknown[]) => arr,
  },
}));

// ── Imports (after jest.mock) ───────────────────────────────────────────────

import cron from "node-cron";
import { Prisma } from "@prisma/client";
import {
  affectsFollowedChannelsList,
  buildChangedChannelUpdateQuery,
  getApiBatchSize,
  hasStreamMetadataChanged,
  isHelixTransitionWithinGrace,
  mergeChannelUpdates,
  MODULE_LOADED_AT_MS,
  selectCheckUpdateCandidates,
  startUpdateLiveStatusJob,
  updateLiveStatusFn,
} from "../update-live-status.job";
import { cacheManager } from "../../utils/cache-manager";
import { prisma, isConnectionReady, warmupConnection } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { retryDatabaseOperation } from "../../utils/db-retry";
import { runWithWriteGuard } from "../../utils/job-write-guard";
import {
  recordJobFailure,
  recordJobSuccess,
  shouldSkipForCircuitBreaker,
} from "../../utils/job-circuit-breaker";
import { memoryMonitor } from "../../utils/memory-monitor";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

const jobEntry = (name: string) => getJobStatusSnapshot().find((j) => j.jobName === name);

import { webSocketGateway } from "../../services/websocket.gateway";
import {
  recordEventSubStreamOffline,
  recordEventSubStreamOnline,
  resetStreamTransitionTracker,
} from "../../utils/stream-transition-tracker";

// ── Setup ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.resetAllMocks();
  resetJobStatusForTests();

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
  it("does not schedule on import; startUpdateLiveStatusJob registers the cron", () => {
    const mockSchedule = cron.schedule as jest.Mock;
    expect(mockSchedule).not.toHaveBeenCalled();

    startUpdateLiveStatusJob();

    expect(mockSchedule).toHaveBeenCalledTimes(1);
    expect(typeof mockSchedule.mock.calls[0][0]).toBe("string");
    expect(typeof mockSchedule.mock.calls[0][1]).toBe("function");
  });

  it("cron callback 先 await 抖動再執行本輪", async () => {
    jest.useFakeTimers();
    try {
      // CRON_JITTER_MAX_MS 預設 3000，random 0.999 → 睡 2997ms
      jest.spyOn(Math, "random").mockReturnValue(0.999);
      startUpdateLiveStatusJob();
      const callback = (cron.schedule as jest.Mock).mock.calls[0][1] as () => Promise<void>;
      const done = callback();
      await Promise.resolve();
      expect(prisma.channel.groupBy).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(2997);
      await done;
      expect(prisma.channel.groupBy).toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
      jest.useRealTimers();
    }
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

      expect(logger.debug).toHaveBeenCalledWith("Jobs", expect.stringContaining("正在執行中"));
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
      // scanned=0 記 0/0 success
      expect(jobEntry("update-live-status")?.lastOutcome).toBe("success");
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
    expect(logger.warn).toHaveBeenCalledWith("Jobs", expect.stringContaining("circuit breaker"));
  });

  // ── DB connection guard ─────────────────────────────────────────────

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
      // DB 未就緒整輪沒跑記 failure
      expect(jobEntry("update-live-status")?.lastOutcome).toBe("failure");
      expect(jobEntry("update-live-status")?.lastError?.code).toBe("DB_NOT_READY");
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
      Prisma.sql`(${"t1"}::text, ${1}::boolean, ${100}::integer, ${"Title"}::text, ${"Game"}::text, ${new Date("2026-03-11T00:00:00.000Z")}::timestamptz, ${new Date()}::timestamptz)`,
    ];
    const query = buildChangedChannelUpdateQuery(values);

    const queryText = (query as unknown as string[][])[0]!.join(" ");
    expect(queryText).toContain("AND EXISTS (");
    expect(queryText).toContain(
      '"currentViewerCount" IS DISTINCT FROM updates."viewerCount"::integer'
    );
    expect(queryText).toContain('"currentTitle" IS DISTINCT FROM updates."titleValue"::text');
    expect(queryText).toContain('"currentGameName" IS DISTINCT FROM updates."gameNameValue"::text');
  });

  it("only updates monitored channels", () => {
    // Helix 查詢期間被停用的頻道不可被寫回 isLive=true
    const values = [
      Prisma.sql`(${"t1"}::text, ${true}::boolean, ${100}::integer, ${"Title"}::text, ${"Game"}::text, ${new Date("2026-03-11T00:00:00.000Z")}::timestamptz, ${new Date()}::timestamptz)`,
    ];
    const queryText = (buildChangedChannelUpdateQuery(values) as unknown as string[][])[0]!.join(
      " "
    );
    expect(queryText).toContain('AND "isMonitored" = true');
  });
});

describe("affectsFollowedChannelsList", () => {
  const startedAt = new Date("2026-12-01T10:00:00.000Z");
  const liveChannel = {
    isLive: true,
    currentTitle: "Title",
    currentGameName: "Game",
    currentStreamStartedAt: startedAt,
  };
  const sameStream = { title: "Title", gameName: "Game", startedAt };

  it("ignores pure viewerCount changes", () => {
    expect(affectsFollowedChannelsList(liveChannel, sameStream)).toBe(false);
  });

  it("detects going live and going offline", () => {
    expect(
      affectsFollowedChannelsList(
        { ...liveChannel, isLive: false, currentStreamStartedAt: null },
        sameStream
      )
    ).toBe(true);
    expect(affectsFollowedChannelsList(liveChannel, undefined)).toBe(true);
  });

  it("ignores channels that stay offline", () => {
    expect(affectsFollowedChannelsList({ ...liveChannel, isLive: false }, undefined)).toBe(false);
  });

  it("detects game and stream restart changes, ignores title (TF)", () => {
    expect(affectsFollowedChannelsList(liveChannel, { ...sameStream, title: "New" })).toBe(false);
    expect(affectsFollowedChannelsList(liveChannel, { ...sameStream, gameName: "Other" })).toBe(
      true
    );
    expect(
      affectsFollowedChannelsList(liveChannel, {
        ...sameStream,
        startedAt: new Date("2026-12-01T12:00:00.000Z"),
      })
    ).toBe(true);
  });
});

describe("updateLiveStatusFn channels_list invalidation", () => {
  const startedAt = new Date("2026-12-01T10:00:00.000Z");

  function channelRow(id: string, overrides: Record<string, unknown> = {}) {
    return {
      id,
      twitchChannelId: `tw-${id}`,
      channelName: `name-${id}`,
      isLive: true,
      lastLiveCheckAt: new Date(),
      currentViewerCount: 100,
      currentTitle: "Title",
      currentGameName: "Game",
      currentStreamStartedAt: startedAt,
      ...overrides,
    };
  }

  function stream(id: string, overrides: Record<string, unknown> = {}) {
    return {
      userId: `tw-${id}`,
      viewerCount: 100,
      title: "Title",
      gameName: "Game",
      startedAt,
      ...overrides,
    };
  }

  beforeEach(() => {
    (cacheManager.invalidateTag as jest.Mock).mockResolvedValue(0);
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue([{ isLive: true, _count: { id: 3 } }]);
  });

  it("does not invalidate when only viewerCount changes (DB still updated)", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([channelRow("a")]);
    mockGetStreamsByUserIdsStrict.mockResolvedValueOnce([stream("a", { viewerCount: 999 })]);

    await updateLiveStatusFn();

    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(cacheManager.invalidateTag).not.toHaveBeenCalled();
    // 已匿名化的刪帳頻道假 ID 不可進 Helix 批次：批次查詢與計數
    // 都必須排除刪帳前綴（字面保留當 oracle，常數漂移時要紅）
    const deletedChannelExclusion = {
      NOT: { twitchChannelId: { startsWith: "DELETED_CHANNEL_" } },
    };
    expect(prisma.channel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining(deletedChannelExclusion) })
    );
    expect(prisma.channel.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining(deletedChannelExclusion) })
    );
  });

  it("invalidates once when a channel goes offline", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([channelRow("a")]);
    mockGetStreamsByUserIdsStrict.mockResolvedValueOnce([]);

    await updateLiveStatusFn();

    // 直播快照 tag 一次 + 轉換頻道的 channel: tag，不清 viewer:channels
    const tags = (cacheManager.invalidateTag as jest.Mock).mock.calls.map((c) => c[0]);
    expect(tags.filter((t) => t === "channels:live-snapshot")).toHaveLength(1);
    expect(tags).not.toContain("viewer:channels");
    expect(tags).toContain("channel:a");
  });

  it("invalidates only once per job even with several changed channels", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([
      channelRow("a"),
      channelRow("b", { isLive: false, currentStreamStartedAt: null }),
      channelRow("c"),
    ]);
    mockGetStreamsByUserIdsStrict.mockResolvedValueOnce([
      stream("a", { title: "Changed" }),
      stream("b"),
      // c 下播
    ]);

    await updateLiveStatusFn();

    const tags = (cacheManager.invalidateTag as jest.Mock).mock.calls.map((c) => c[0]);
    expect(tags.filter((t) => t === "channels:live-snapshot")).toHaveLength(1);
    expect(tags).not.toContain("viewer:channels");
  });

  // 開關台轉換要在推播前清快取，不是整輪結束才清
  it("invalidates before broadcasting a live transition (FF)", async () => {
    resetStreamTransitionTracker();
    // 先暖身一輪看到 ff1 在線，否則首掃下播被重啟抑制、不推播
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([channelRow("ff1")]);
    mockGetStreamsByUserIdsStrict.mockResolvedValueOnce([stream("ff1")]);
    await updateLiveStatusFn();
    (webSocketGateway.broadcastStreamStatus as jest.Mock).mockClear();
    (cacheManager.invalidateTag as jest.Mock).mockClear();
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([channelRow("ff1")]);
    mockGetStreamsByUserIdsStrict.mockResolvedValueOnce([]);

    await updateLiveStatusFn();

    const broadcast = webSocketGateway.broadcastStreamStatus as jest.Mock;
    expect(broadcast).toHaveBeenCalled();
    expect((cacheManager.invalidateTag as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      broadcast.mock.invocationCallOrder[0]!
    );
  });

  it("does not fail the job when invalidation throws", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([channelRow("a")]);
    mockGetStreamsByUserIdsStrict.mockResolvedValueOnce([]);
    (cacheManager.invalidateTag as jest.Mock).mockRejectedValueOnce(new Error("redis down"));

    await updateLiveStatusFn();

    expect(logger.warn).toHaveBeenCalledWith("Jobs", "失效追蹤頻道列表快取失敗", expect.any(Error));
    // 批次失效失敗保留 dirty，整輪尾再清一次直播快照
    const tags = (cacheManager.invalidateTag as jest.Mock).mock.calls.map((c) => c[0]);
    expect(tags.filter((t) => t === "channels:live-snapshot")).toHaveLength(2);
    expect(logger.error).not.toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("直播狀態更新任務執行失敗"),
      expect.anything()
    );
  });

  it("整批查詢失敗記 failure，processed=0 輪次不掩蓋", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([channelRow("a")]);
    mockGetStreamsByUserIdsStrict.mockRejectedValueOnce(new Error("helix down"));

    await updateLiveStatusFn();

    expect(jobEntry("update-live-status")?.lastOutcome).toBe("failure");
    expect(jobEntry("update-live-status")?.lastFailed).toBe(1);
    expect(jobEntry("update-live-status")?.lastSucceeded).toBe(0);

    // 下一輪 processed=0（頻道已消失）不記錄，failure 保留
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([]);
    await updateLiveStatusFn();
    expect(jobEntry("update-live-status")?.lastOutcome).toBe("failure");
  });
});

describe("updateLiveStatusFn stream status push only after DB write", () => {
  const startedAt = new Date("2026-12-01T10:00:00.000Z");
  const broadcast = () => webSocketGateway.broadcastStreamStatus as jest.Mock;

  function channelRow(id: string, isLive: boolean) {
    return {
      id,
      twitchChannelId: `tw-${id}`,
      channelName: `name-${id}`,
      isLive,
      lastLiveCheckAt: new Date(),
      currentViewerCount: isLive ? 100 : 0,
      currentTitle: isLive ? "Title" : null,
      currentGameName: isLive ? "Game" : null,
      currentStreamStartedAt: isLive ? startedAt : null,
    };
  }

  function stream(id: string) {
    return { userId: `tw-${id}`, viewerCount: 100, title: "Title", gameName: "Game", startedAt };
  }

  function emittedFor(event: string, channelId: string) {
    return broadcast().mock.calls.filter(
      (c) => c[0] === event && (c[1] as { channelId?: string }).channelId === channelId
    );
  }

  // streams 改依請求 id 回傳，不用 Once 佇列——慢速輪詢
  // 沒掃到時 Once 值會殘留、與下一輪錯位，測試結果取決於先前執行次數。
  let pendingStreams: { userId: string }[] = [];
  async function runOnce(rows: unknown[], streams: { userId: string }[]) {
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce(rows);
    pendingStreams = streams;
    await updateLiveStatusFn();
  }

  beforeEach(async () => {
    (cacheManager.invalidateTag as jest.Mock).mockResolvedValue(0);
    // 先前 describe 可能留下未消費的 groupBy Once 佇列，
    // 會改變 adaptiveSlowPollGroups 讓慢速輪詢掃不到；先 reset 再設值
    (prisma.channel.groupBy as jest.Mock).mockReset();
    (prisma.channel.findMany as jest.Mock).mockReset();
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    mockGetStreamsByUserIdsStrict.mockReset();
    mockGetStreamsByUserIdsStrict.mockImplementation(async (ids: string[]) =>
      pendingStreams.filter((s) => ids.includes(s.userId))
    );
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue([{ isLive: true, _count: { id: 1 } }]);
    // 重啟抑制看 startedAt、無首輪旗標，不需暖身輪次
    broadcast().mockClear();
  });

  it("does not push stream.offline when the DB write fails, and pushes once it succeeds", async () => {
    // 先暖身看到在線，否則擋下推播的是重啟抑制而非寫入失敗
    await runOnce([channelRow("off1", true)], [stream("off1")]);
    (prisma.$executeRaw as jest.Mock).mockRejectedValueOnce(new Error("write failed"));
    await runOnce([channelRow("off1", true)], []);
    expect(emittedFor("stream.offline", "off1")).toHaveLength(0);

    await runOnce([channelRow("off1", true)], []);
    expect(emittedFor("stream.offline", "off1")).toHaveLength(1);
  });

  it("does not push stream.online when the DB write fails", async () => {
    // 離線頻道走慢速輪詢分組（預設 5 組輪流），跑滿一圈確保有被掃到
    const SLOW_POLL_ROUND = 5;
    (prisma.$executeRaw as jest.Mock).mockRejectedValue(new Error("write failed"));
    for (let i = 0; i < SLOW_POLL_ROUND; i++) {
      await runOnce([channelRow("on1", false)], [stream("on1")]);
    }
    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(emittedFor("stream.online", "on1")).toHaveLength(0);

    // 失敗不會佔用防抖額度，寫入成功後仍會推播
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
    for (let i = 0; i < SLOW_POLL_ROUND; i++) {
      await runOnce([channelRow("on1", false)], [stream("on1")]);
    }
    expect(emittedFor("stream.online", "on1")).toHaveLength(1);
  });

  it("does not push when the update is skipped due to memory limit", async () => {
    // 先暖身看到在線，避免重啟抑制假綠（本案例要驗記憶體跳過）
    await runOnce([channelRow("mem1", true)], [stream("mem1")]);
    (prisma.$executeRaw as jest.Mock).mockClear();
    broadcast().mockClear();
    (memoryMonitor.isOverLimit as jest.Mock).mockReturnValue(true);
    await runOnce([channelRow("mem1", true)], []);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(emittedFor("stream.offline", "mem1")).toHaveLength(0);
    // 記憶體 break 跳過者算 skipped、不可算成功，整輪 partial
    expect(jobEntry("update-live-status")?.lastOutcome).toBe("partial");
    expect(jobEntry("update-live-status")?.lastSkipped).toBe(1);
    expect(jobEntry("update-live-status")?.lastSucceeded).toBe(0);
  });

  it("still pushes when the unchanged-channel check-time updateMany fails", async () => {
    // 狀態批次寫成功後，未變化頻道檢查時間 updateMany 丟錯不可吞掉推播
    const staleCheck = new Date(Date.now() - 60 * 60 * 1000);
    // 迴圈前一輪暖身全部 id 看到在線（慢速組輪替多一輪不影響跑滿一圈），
    // 否則 ckoff 首掃下播被重啟抑制；寫入失敗 mock 須在暖身後才設
    await runOnce(
      [
        ...[0, 1, 2, 3, 4].map((i) => channelRow(`ckoff${i}`, true)),
        { ...channelRow("ckstay", true), lastLiveCheckAt: staleCheck },
      ],
      [...[0, 1, 2, 3, 4].map((i) => stream(`ckoff${i}`)), stream("ckstay")]
    );
    broadcast().mockClear();
    (prisma.channel.updateMany as jest.Mock).mockClear();
    (prisma.channel.updateMany as jest.Mock).mockRejectedValue(new Error("check-time failed"));
    // 檢查時間候選受慢速輪詢分組限制，跑滿一圈確保 updateMany 至少被觸發一次
    const SLOW_POLL_ROUND = 5;
    for (let i = 0; i < SLOW_POLL_ROUND; i++) {
      const offId = `ckoff${i}`;
      await runOnce(
        [
          channelRow(offId, true),
          // 固定 id：分組由 id 決定，換 id 會與輪詢索引同步位移而永遠對不上
          { ...channelRow("ckstay", true), lastLiveCheckAt: staleCheck },
        ],
        [stream("ckstay")]
      );
      expect(emittedFor("stream.offline", offId)).toHaveLength(1);
    }

    expect(prisma.channel.updateMany).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("未變化頻道的檢查時間失敗"),
      "check-time failed"
    );
    expect(logger.error).not.toHaveBeenCalledWith(
      "Jobs",
      expect.stringContaining("直播狀態更新任務執行失敗"),
      expect.anything()
    );
  });

  it("checks never-checked channels this round and does not toast on first discovery", async () => {
    // lastLiveCheckAt IS NULL 的頻道不受慢速輪詢分組限制，本輪必查；
    // 首次發現在播只寫 DB、推 channel.update，不推 stream.online。
    const ids = ["fc0", "fc1", "fc2", "fc3", "fc4", "fc5", "fc6"];
    const rows = ids.map((id) => ({ ...channelRow(id, false), lastLiveCheckAt: null }));
    (prisma.$executeRaw as jest.Mock).mockClear();
    await runOnce(
      rows,
      ids.map((id) => stream(id))
    );

    expect(mockGetStreamsByUserIdsStrict).toHaveBeenLastCalledWith(ids.map((id) => `tw-${id}`));
    expect(prisma.$executeRaw).toHaveBeenCalled();
    // 分類階段的 channel.update 推播在 DB 寫入
    // ($executeRaw) 之前（拆分語意，寫入失敗也照推 channel.update）
    const channelUpdateOrders = broadcast()
      .mock.calls.map((c, i) =>
        c[0] === "channel.update" ? (broadcast().mock.invocationCallOrder[i] ?? -1) : -1
      )
      .filter((order) => order >= 0);
    expect(channelUpdateOrders).toHaveLength(ids.length);
    expect(Math.max(...channelUpdateOrders)).toBeLessThan(
      (prisma.$executeRaw as jest.Mock).mock.invocationCallOrder[0]!
    );
    for (const id of ids) {
      expect(emittedFor("channel.update", id)).toHaveLength(1);
      expect(emittedFor("stream.online", id)).toHaveLength(0);
    }
  });

  it("writes check time for never-checked offline channels regardless of poll group", async () => {
    const ids = ["fo0", "fo1", "fo2", "fo3", "fo4", "fo5", "fo6"];
    const rows = ids.map((id) => ({ ...channelRow(id, false), lastLiveCheckAt: null }));
    await runOnce(rows, []);

    expect(mockGetStreamsByUserIdsStrict).toHaveBeenLastCalledWith(ids.map((id) => `tw-${id}`));
    // where 含 isMonitored，停用頻道不可被寫回檢查時間
    expect(prisma.channel.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ids }, isMonitored: true },
      data: { lastLiveCheckAt: expect.any(Date) },
    });
  });

  it("does not toast stream.offline on the first check after re-enabling", async () => {
    // 停用期間殘留 isLive=true 的頻道重新啟用（lastLiveCheckAt=null）後，
    // 首查發現離線只寫 DB 校正，不推下播 toast。
    const rows = [{ ...channelRow("reen1", true), lastLiveCheckAt: null }];
    await runOnce(rows, []);

    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(emittedFor("stream.offline", "reen1")).toHaveLength(0);
  });

  it("still pushes stream.online for an already-checked channel going live", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([channelRow("seen1", false)]);
    mockGetStreamsByUserIdsStrict.mockResolvedValue([stream("seen1")]);
    for (let i = 0; i < 12 && emittedFor("stream.online", "seen1").length === 0; i++) {
      await updateLiveStatusFn();
    }
    expect(emittedFor("stream.online", "seen1")).toHaveLength(1);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    mockGetStreamsByUserIdsStrict.mockResolvedValue([]);
  });

  it("debounces repeated stream.offline for the same channel", async () => {
    // 先暖身看到在線，否則第一次下播被重啟抑制、驗不到防抖
    await runOnce([channelRow("off2", true)], [stream("off2")]);
    await runOnce([channelRow("off2", true)], []);
    await runOnce([channelRow("off2", true)], []);
    expect(emittedFor("stream.offline", "off2")).toHaveLength(1);
  });

  it("does not swallow a real offline after a successful online write", async () => {
    // 關台 → 開台（寫入成功）→ 再關台，即使在 offline 窗口內也要推第二次
    // 先暖身看到在線，否則第一次關台被重啟抑制
    await runOnce([channelRow("flip1", true)], [stream("flip1")]);
    await runOnce([channelRow("flip1", true)], []);
    expect(emittedFor("stream.offline", "flip1")).toHaveLength(1);

    // 離線頻道走慢速輪詢分組，輪到它才會被掃到；用持續性 mock 跑到寫入開台為止
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([channelRow("flip1", false)]);
    mockGetStreamsByUserIdsStrict.mockResolvedValue([stream("flip1")]);
    for (let i = 0; i < 12 && emittedFor("stream.online", "flip1").length === 0; i++) {
      await updateLiveStatusFn();
    }
    expect(emittedFor("stream.online", "flip1")).toHaveLength(1);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    mockGetStreamsByUserIdsStrict.mockResolvedValue([]);

    await runOnce([channelRow("flip1", true)], []);
    expect(emittedFor("stream.offline", "flip1")).toHaveLength(2);
  });
});

describe("isHelixTransitionWithinGrace", () => {
  const nowMs = Date.parse("2026-12-12T12:00:00.000Z");
  const MIN = 60 * 1000;

  beforeEach(() => resetStreamTransitionTracker());

  it("holds a Helix offline when the stream started less than 3 minutes ago", () => {
    const channel = { id: "g1", isLive: true, currentStreamStartedAt: new Date(nowMs - MIN) };
    expect(isHelixTransitionWithinGrace(channel, undefined, nowMs)).toBe(true);
  });

  it("allows a Helix offline once the stream is older than the grace window", () => {
    const channel = { id: "g1", isLive: true, currentStreamStartedAt: new Date(nowMs - 5 * MIN) };
    expect(isHelixTransitionWithinGrace(channel, undefined, nowMs)).toBe(false);
    expect(
      isHelixTransitionWithinGrace({ ...channel, currentStreamStartedAt: null }, undefined, nowMs)
    ).toBe(false);
  });

  it("ignores a stale Helix online within the window after an EventSub offline", () => {
    const channel = { id: "g2", isLive: false, currentStreamStartedAt: null };
    const oldStart = new Date(nowMs - 2 * 60 * MIN);
    recordEventSubStreamOffline("g2", nowMs - MIN);
    expect(isHelixTransitionWithinGrace(channel, { startedAt: oldStart }, nowMs)).toBe(true);
    // 超過窗口就信任 Helix
    expect(isHelixTransitionWithinGrace(channel, { startedAt: oldStart }, nowMs + 5 * MIN)).toBe(
      false
    );
  });

  it("lets a real restart after the EventSub offline through", () => {
    const channel = { id: "g3", isLive: false, currentStreamStartedAt: null };
    recordEventSubStreamOffline("g3", nowMs - 2 * MIN);
    const newStart = new Date(nowMs - MIN);
    expect(isHelixTransitionWithinGrace(channel, { startedAt: newStart }, nowMs)).toBe(false);
  });

  it("does not hold a Helix online without an EventSub offline record", () => {
    const channel = { id: "g4", isLive: false, currentStreamStartedAt: null };
    expect(isHelixTransitionWithinGrace(channel, { startedAt: new Date(nowMs) }, nowMs)).toBe(
      false
    );
  });
});

describe("updateLiveStatusFn vs EventSub races", () => {
  const broadcast = () => webSocketGateway.broadcastStreamStatus as jest.Mock;
  const oldStart = new Date(Date.now() - 2 * 60 * 60 * 1000);

  function row(id: string, isLive: boolean, startedAt: Date | null) {
    return {
      id,
      twitchChannelId: `tw-${id}`,
      channelName: `name-${id}`,
      isLive,
      lastLiveCheckAt: new Date(),
      currentViewerCount: isLive ? 100 : 0,
      currentTitle: isLive ? "Title" : null,
      currentGameName: isLive ? "Game" : null,
      currentStreamStartedAt: startedAt,
    };
  }

  function emittedFor(event: string, channelId: string) {
    return broadcast().mock.calls.filter(
      (c) => c[0] === event && (c[1] as { channelId?: string }).channelId === channelId
    );
  }

  // 防抖擋下的 stream.online 仍會推送（notify:false 只同步狀態），
  // toast 次數以 notify !== false 計算。
  function notifiedFor(event: string, channelId: string) {
    return emittedFor(event, channelId).filter(
      (c) => (c[1] as { notify?: boolean }).notify !== false
    );
  }

  /** 離線頻道走慢速輪詢分組，跑滿最大分組數確保至少被掃到一次 */
  async function runFullSlowRound(rows: unknown[], streams: unknown[]) {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue(rows);
    mockGetStreamsByUserIdsStrict.mockResolvedValue(streams);
    for (let i = 0; i < 12; i++) {
      await updateLiveStatusFn();
    }
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    mockGetStreamsByUserIdsStrict.mockResolvedValue([]);
  }

  beforeEach(async () => {
    (cacheManager.invalidateTag as jest.Mock).mockResolvedValue(0);
    // 先前 describe 可能留下未消費的 groupBy Once 佇列，
    // 會改變 adaptiveSlowPollGroups 讓慢速輪詢掃不到；先 reset 再設值
    (prisma.channel.groupBy as jest.Mock).mockReset();
    (prisma.channel.findMany as jest.Mock).mockReset();
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    mockGetStreamsByUserIdsStrict.mockReset();
    mockGetStreamsByUserIdsStrict.mockImplementation(async () => []);
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue([{ isLive: true, _count: { id: 1 } }]);
    // 重啟抑制看 startedAt、無首輪旗標，不需暖身輪次
    resetStreamTransitionTracker();
    broadcast().mockClear();
    (prisma.$executeRaw as jest.Mock).mockClear();
  });

  it("does not flip a just-started (EventSub) stream offline while Helix lags", async () => {
    const justStarted = new Date(Date.now() - 30 * 1000);
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([row("ei1", true, justStarted)]);
    mockGetStreamsByUserIdsStrict.mockResolvedValueOnce([]);
    await updateLiveStatusFn();

    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(emittedFor("stream.offline", "ei1")).toHaveLength(0);
  });

  it("ignores a stale Helix online right after an EventSub offline", async () => {
    recordEventSubStreamOffline("ei2");
    await runFullSlowRound(
      [row("ei2", false, null)],
      [{ userId: "tw-ei2", viewerCount: 10, title: "T", gameName: "G", startedAt: oldStart }]
    );

    expect(prisma.$executeRaw).not.toHaveBeenCalled();
    expect(emittedFor("stream.online", "ei2")).toHaveLength(0);
    expect(emittedFor("channel.update", "ei2")).toHaveLength(0);
  });

  it("still applies a real restart that began after the EventSub offline", async () => {
    recordEventSubStreamOffline("ei3", Date.now() - 60 * 1000);
    // startedAt 須晚於模組載入時間，否則被重啟抑制擋下而非驗證本案例
    const newStart = new Date(Math.max(Date.now() - 10 * 1000, MODULE_LOADED_AT_MS + 1000));
    await runFullSlowRound(
      [row("ei3", false, null)],
      [{ userId: "tw-ei3", viewerCount: 10, title: "T", gameName: "G", startedAt: newStart }]
    );

    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(notifiedFor("stream.online", "ei3")).toHaveLength(1);
  });

  it("shares the online debounce with EventSub so Helix does not toast again", async () => {
    recordEventSubStreamOnline("ei4");
    // startedAt 須晚於模組載入時間，否則擋下它的是重啟抑制而非共用防抖
    const postLoadStart = new Date(Math.max(Date.now() - 10 * 1000, MODULE_LOADED_AT_MS + 1000));
    await runFullSlowRound(
      [row("ei4", false, null)],
      [{ userId: "tw-ei4", viewerCount: 10, title: "T", gameName: "G", startedAt: postLoadStart }]
    );

    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(notifiedFor("stream.online", "ei4")).toHaveLength(0);
    // 防抖只擋 toast，開台狀態仍以 notify:false 推給前端
    const stateOnly = emittedFor("stream.online", "ei4");
    expect(stateOnly.length).toBeGreaterThan(0);
    expect(stateOnly[0][1]).toEqual(expect.objectContaining({ notify: false }));
  });

  it("shares the offline debounce with EventSub so Helix does not push offline twice", async () => {
    // 先暖身看到在線，否則擋下推播的是重啟抑制而非共用防抖（假綠）；
    // EventSub 下播記錄須在暖身後才寫
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([row("ei5", true, oldStart)]);
    mockGetStreamsByUserIdsStrict.mockResolvedValueOnce([
      { userId: "tw-ei5", viewerCount: 100, title: "Title", gameName: "Game", startedAt: oldStart },
    ]);
    await updateLiveStatusFn();
    broadcast().mockClear();
    (prisma.$executeRaw as jest.Mock).mockClear();
    recordEventSubStreamOffline("ei5");
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([row("ei5", true, oldStart)]);
    mockGetStreamsByUserIdsStrict.mockResolvedValueOnce([]);
    await updateLiveStatusFn();

    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(emittedFor("stream.offline", "ei5")).toHaveLength(0);
  });
});

// ── 拆出的純函式 ────────────────────────────────────────────────

describe("mergeChannelUpdates", () => {
  const startedAt = new Date("2026-12-25T00:00:00Z");

  it("keeps changed first, live overwrites metadata but not isLive", () => {
    const merged = mergeChannelUpdates(
      [
        { twitchId: "a", isLive: true, viewerCount: 1, title: "old", gameName: "g", startedAt },
        { twitchId: "b", isLive: false, viewerCount: 0, title: "", gameName: "", startedAt: null },
      ],
      [{ twitchId: "a", viewerCount: 2, title: "new", gameName: "g2", startedAt }]
    );
    expect(merged.map((u) => u.twitchId)).toEqual(["a", "b"]);
    expect(merged[0]).toEqual({
      twitchId: "a",
      isLive: true,
      viewerCount: 2,
      title: "new",
      gameName: "g2",
      startedAt,
    });
    expect(merged[1]!.isLive).toBe(false);
  });

  it("keeps isLive undefined for metadata-only updates (SQL NULL)", () => {
    const merged = mergeChannelUpdates(
      [],
      [{ twitchId: "a", viewerCount: 1, title: "t", gameName: "g", startedAt }]
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]!.isLive).toBeUndefined();
  });
});

describe("hasStreamMetadataChanged", () => {
  const startedAt = new Date("2026-12-25T00:00:00Z");
  const channel = {
    currentViewerCount: 10,
    currentTitle: "t",
    currentGameName: "g",
    currentStreamStartedAt: startedAt,
  };
  const stream = { viewerCount: 10, title: "t", gameName: "g", startedAt };

  it("is false when nothing changed", () => {
    expect(hasStreamMetadataChanged(channel, stream)).toBe(false);
  });

  it.each([
    ["viewerCount", { ...stream, viewerCount: 11 }],
    ["title", { ...stream, title: "t2" }],
    ["gameName", { ...stream, gameName: "g2" }],
    ["startedAt", { ...stream, startedAt: new Date(startedAt.getTime() + 1000) }],
  ])("detects %s change", (_label, changed) => {
    expect(hasStreamMetadataChanged(channel, changed)).toBe(true);
  });
});

describe("selectCheckUpdateCandidates", () => {
  const now = new Date("2026-12-25T01:00:00Z");
  const row = (id: string, lastLiveCheckAt: Date | null) =>
    ({
      id,
      twitchChannelId: id,
      channelName: id,
      isLive: false,
      lastLiveCheckAt,
      currentViewerCount: null,
      currentTitle: null,
      currentGameName: null,
      currentStreamStartedAt: null,
    }) as never;
  const stale = new Date(now.getTime() - 10 * 60 * 1000);
  const fresh = new Date(now.getTime() - 60 * 1000);

  it("always includes first-check channels without consuming budget", () => {
    const { candidates, budgetUsed } = selectCheckUpdateCandidates(
      [row("first", null), row("stale", stale), row("fresh", fresh)],
      now,
      1,
      0,
      0
    );
    expect(candidates.map((c: { id: string }) => c.id)).toEqual(["first"]);
    expect(budgetUsed).toBe(0);
  });

  it("caps stale channels by budget and reports usage", () => {
    const { candidates, budgetUsed } = selectCheckUpdateCandidates(
      [row("a", stale), row("b", stale), row("c", stale)],
      now,
      1,
      0,
      2
    );
    expect(candidates).toHaveLength(2);
    expect(budgetUsed).toBe(2);
  });
});

describe("getApiBatchSize", () => {
  it.each([
    [1000, 100],
    [1001, 80],
    [2000, 80],
    [2001, 60],
  ])("scannedCount=%i -> %i", (scannedCount, expected) => {
    expect(getApiBatchSize(scannedCount)).toBe(expected);
  });
});

describe("updateLiveStatusFn circuit-breaker recording", () => {
  it("records neither success nor failure when no monitored channels", async () => {
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue([]);
    await updateLiveStatusFn();
    expect(recordJobSuccess).not.toHaveBeenCalled();
    expect(recordJobFailure).not.toHaveBeenCalled();
  });

  it("records failure when the counts query throws", async () => {
    (prisma.channel.groupBy as jest.Mock).mockRejectedValue(new Error("db down"));
    await updateLiveStatusFn();
    expect(recordJobFailure).toHaveBeenCalledWith("update-live-status", expect.any(Error));
    expect(recordJobSuccess).not.toHaveBeenCalled();
  });
});

// ── 殘餘測試缺口 ────────────────────────────────────────────────

describe("updateLiveStatusFn pagination/budget/dirty/outer-catch", () => {
  const xbStartedAt = new Date("2026-12-01T10:00:00.000Z");

  function xbRow(id: string, overrides: Record<string, unknown> = {}) {
    return {
      id,
      twitchChannelId: `tw-${id}`,
      channelName: `name-${id}`,
      isLive: true,
      lastLiveCheckAt: new Date(),
      currentViewerCount: 100,
      currentTitle: "Title",
      currentGameName: "Game",
      currentStreamStartedAt: xbStartedAt,
      ...overrides,
    };
  }

  function xbStream(twitchId: string, overrides: Record<string, unknown> = {}) {
    return {
      userId: twitchId,
      viewerCount: 100,
      title: "Title",
      gameName: "Game",
      startedAt: xbStartedAt,
      ...overrides,
    };
  }

  // 主場景前清呼叫紀錄與 job-status；只 clear 不 reset，保留
  // retry/write-guard 直通實作（reset 會清掉）。
  function resetMocksForMainRun() {
    jest.clearAllMocks();
    resetJobStatusForTests();
    (retryDatabaseOperation as jest.Mock).mockImplementation((fn: () => unknown) => fn());
    (runWithWriteGuard as jest.Mock).mockImplementation((_key: string, fn: () => unknown) => fn());
    (isConnectionReady as jest.Mock).mockReturnValue(true);
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);
    (cacheManager.invalidateTag as jest.Mock).mockResolvedValue(0);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
    (prisma.channel.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
    (memoryMonitor.isOverLimit as jest.Mock).mockReturnValue(false);
  }

  // slowPollIndex 是模組狀態（組數固定 5 時每輪 +1）。用共用
  // twitchChannelId 的離線 probe 跑到被掃到為止對齊：命中輪 index =
  // 該 id 的 poll group；之後空跑 emptyRunsAfterHit 輪，主場景 index
  // 可預測（0 = 下一輪必被過濾、4 = 下一輪必命中），不需複製
  // getPollGroup。呼叫前須先設 groupBy 使 adaptive 組數為 5。
  async function alignSlowPollGroup(twitchId: string, emptyRunsAfterHit: number) {
    const probe = xbRow("xb-probe", {
      twitchChannelId: twitchId,
      isLive: false,
      currentViewerCount: 0,
      currentTitle: null,
      currentGameName: null,
      currentStreamStartedAt: null,
    });
    mockGetStreamsByUserIdsStrict.mockReset();
    mockGetStreamsByUserIdsStrict.mockResolvedValue([]);
    let hit = false;
    for (let i = 0; i < 12 && !hit; i++) {
      (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([probe]);
      await updateLiveStatusFn();
      hit = mockGetStreamsByUserIdsStrict.mock.calls.length > 0;
    }
    expect(hit).toBe(true);
    expect(mockGetStreamsByUserIdsStrict).toHaveBeenCalledWith([twitchId]);
    for (let i = 0; i < emptyRunsAfterHit; i++) {
      (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([]);
      await updateLiveStatusFn();
    }
    resetMocksForMainRun();
  }

  it("外層 catch 記錄已處理計數與額外 failure（XB）", async () => {
    // 第 1 頁 500 個 live 未變化頻道（5 批，其中 1 批 Helix 失敗跳過
    // 100 個），第 2 頁查詢拋錯進外層 catch：succeeded 須保留已處理
    // 的 400、failed = 跳過 100 + 外層 1，lastError 是外層錯誤。
    const rows = Array.from({ length: 500 }, (_, i) =>
      xbRow(`xb-outer-${String(i).padStart(3, "0")}`)
    );
    const streamByTwitchId = new Map(
      rows.map((r) => [r.twitchChannelId, xbStream(r.twitchChannelId)])
    );
    const helixError = Object.assign(new Error("helix down"), { code: "HELIX_DOWN" });
    const pageError = Object.assign(new Error("page2 down"), { code: "PAGE2_DOWN" });
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue([
      { isLive: true, _count: { id: 501 } },
    ]);
    (prisma.channel.findMany as jest.Mock)
      .mockResolvedValueOnce(rows)
      .mockRejectedValueOnce(pageError);
    mockGetStreamsByUserIdsStrict.mockReset();
    mockGetStreamsByUserIdsStrict.mockImplementation(async (ids: string[]) => {
      if (ids.includes(rows[200]!.twitchChannelId)) throw helixError;
      return ids.map((id) => streamByTwitchId.get(id)).filter(Boolean);
    });

    await updateLiveStatusFn();

    expect(prisma.channel.findMany).toHaveBeenCalledTimes(2);
    expect((prisma.channel.findMany as jest.Mock).mock.calls[1][0].where.id.gt).toBe(rows[499]!.id);
    expect(jobEntry("update-live-status")?.lastOutcome).toBe("partial");
    expect(jobEntry("update-live-status")?.lastSucceeded).toBe(400);
    expect(jobEntry("update-live-status")?.lastFailed).toBe(101);
    expect(jobEntry("update-live-status")?.lastSkipped).toBe(0);
    expect(jobEntry("update-live-status")?.lastError?.code).toBe("PAGE2_DOWN");
    expect(recordJobFailure).toHaveBeenCalledWith("update-live-status", pageError);
    expect(recordJobSuccess).not.toHaveBeenCalled();
    // 本輪無變動、dirty 為 false，外層 catch 不可無條件清快取
    expect(cacheManager.invalidateTag).not.toHaveBeenCalled();
  });

  it("整頁被慢速輪詢過濾時 continue 到下一頁（XB）", async () => {
    const sharedTwitchId = "tw-xb-shared-page";
    const groupByRows = [
      { isLive: true, _count: { id: 1 } },
      { isLive: false, _count: { id: 500 } },
    ];
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue(groupByRows);
    await alignSlowPollGroup(sharedTwitchId, 0);

    const filteredPage = Array.from({ length: 500 }, (_, i) =>
      xbRow(`xb-page-${String(i).padStart(3, "0")}`, {
        twitchChannelId: sharedTwitchId,
        isLive: false,
        currentViewerCount: 0,
        currentTitle: null,
        currentGameName: null,
        currentStreamStartedAt: null,
      })
    );
    const liveRow = xbRow("xb-page-live");
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue(groupByRows);
    (prisma.channel.findMany as jest.Mock)
      .mockResolvedValueOnce(filteredPage)
      .mockResolvedValueOnce([liveRow]);
    mockGetStreamsByUserIdsStrict.mockReset();
    mockGetStreamsByUserIdsStrict.mockResolvedValue([xbStream(liveRow.twitchChannelId)]);

    await updateLiveStatusFn();

    expect(prisma.channel.findMany).toHaveBeenCalledTimes(2);
    expect((prisma.channel.findMany as jest.Mock).mock.calls[1][0].where.id.gt).toBe(
      filteredPage[499]!.id
    );
    expect(mockGetStreamsByUserIdsStrict).toHaveBeenCalledTimes(1);
    expect(mockGetStreamsByUserIdsStrict).toHaveBeenCalledWith([liveRow.twitchChannelId]);
    expect(jobEntry("update-live-status")?.lastOutcome).toBe("success");
    expect(jobEntry("update-live-status")?.lastSucceeded).toBe(1);
    expect(jobEntry("update-live-status")?.lastFailed).toBe(0);
  });

  it("整頁被過濾後遇到空頁結束且不記錄 job-status（XB）", async () => {
    const sharedTwitchId = "tw-xb-shared-empty";
    const groupByRows = [{ isLive: false, _count: { id: 500 } }];
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue(groupByRows);
    await alignSlowPollGroup(sharedTwitchId, 0);

    const filteredPage = Array.from({ length: 500 }, (_, i) =>
      xbRow(`xb-empty-${String(i).padStart(3, "0")}`, {
        twitchChannelId: sharedTwitchId,
        isLive: false,
        currentViewerCount: 0,
        currentTitle: null,
        currentGameName: null,
        currentStreamStartedAt: null,
      })
    );
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue(groupByRows);
    (prisma.channel.findMany as jest.Mock)
      .mockResolvedValueOnce(filteredPage)
      .mockResolvedValueOnce([]);
    mockGetStreamsByUserIdsStrict.mockReset();
    mockGetStreamsByUserIdsStrict.mockResolvedValue([]);

    await updateLiveStatusFn();

    expect(prisma.channel.findMany).toHaveBeenCalledTimes(2);
    expect(mockGetStreamsByUserIdsStrict).not.toHaveBeenCalled();
    expect(jobEntry("update-live-status")?.lastOutcome).toBe("unknown");
    expect(jobEntry("update-live-status")?.lastSucceeded).toBeNull();
  });

  it("check-time budget 跨批共用且寫入失敗不退預算（XB）", async () => {
    const sharedTwitchId = "tw-xb-shared-budget";
    const groupByRows = [{ isLive: true, _count: { id: 400 } }];
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue(groupByRows);
    await alignSlowPollGroup(sharedTwitchId, 4);

    // 400 個 live 未變化但檢查時間 stale，twitch id 全屬本輪 poll
    // group；API batch 100 分 4 批，budget 300 只夠前 3 批。
    const staleCheck = new Date(Date.now() - 10 * 60 * 1000);
    const rows = Array.from({ length: 400 }, (_, i) =>
      xbRow(`xb-budget-${String(i).padStart(3, "0")}`, {
        twitchChannelId: sharedTwitchId,
        lastLiveCheckAt: staleCheck,
      })
    );
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue(groupByRows);
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce(rows);
    mockGetStreamsByUserIdsStrict.mockReset();
    mockGetStreamsByUserIdsStrict.mockResolvedValue([xbStream(sharedTwitchId)]);
    // 第一批寫入失敗：預算已在寫入前扣除，不退還（退還會變 4 次寫入）
    (prisma.channel.updateMany as jest.Mock)
      .mockRejectedValueOnce(new Error("check-time write failed"))
      .mockResolvedValue({ count: 100 });

    await updateLiveStatusFn();

    const updateCalls = (prisma.channel.updateMany as jest.Mock).mock.calls;
    expect(updateCalls).toHaveLength(3);
    const writtenIds = updateCalls.flatMap((c) => c[0].where.id.in as string[]);
    expect(writtenIds).toEqual(rows.slice(0, 300).map((r) => r.id));
    // 第一批整批跳過 100 個，其餘 300 個成功
    expect(jobEntry("update-live-status")?.lastOutcome).toBe("partial");
    expect(jobEntry("update-live-status")?.lastSucceeded).toBe(300);
    expect(jobEntry("update-live-status")?.lastFailed).toBe(100);
  });

  it("dirty 清除與後批再設：轉換/遊戲變動三組（XB）", async () => {
    type BatchKind = "transition" | "game" | "none";
    async function runDirtyScenario(
      prefix: string,
      firstKind: BatchKind,
      secondKind: BatchKind
    ): Promise<{ viewerInvalidations: number; tags: string[] }> {
      resetMocksForMainRun();
      (prisma.channel.groupBy as jest.Mock).mockResolvedValue([
        { isLive: true, _count: { id: 101 } },
      ]);
      // 101 個頻道分 2 批（100 + 1）；批首頻道依 kind 變動，其餘未變化
      const rows = Array.from({ length: 101 }, (_, i) => xbRow(`${prefix}-${i}`));
      const streams = new Map(rows.map((r) => [r.twitchChannelId, xbStream(r.twitchChannelId)]));
      if (firstKind === "transition") streams.delete(rows[0]!.twitchChannelId);
      if (firstKind === "game") {
        streams.set(
          rows[0]!.twitchChannelId,
          xbStream(rows[0]!.twitchChannelId, { gameName: "Other" })
        );
      }
      if (secondKind === "game") {
        streams.set(
          rows[100]!.twitchChannelId,
          xbStream(rows[100]!.twitchChannelId, { gameName: "Other" })
        );
      }
      (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce(rows);
      mockGetStreamsByUserIdsStrict.mockReset();
      mockGetStreamsByUserIdsStrict.mockImplementation(async (ids: string[]) =>
        ids.map((id) => streams.get(id)).filter(Boolean)
      );

      await updateLiveStatusFn();

      const tags = (cacheManager.invalidateTag as jest.Mock).mock.calls.map((c) => c[0] as string);
      return {
        viewerInvalidations: tags.filter((t) => t === "channels:live-snapshot").length,
        tags,
      };
    }

    // 批1轉換清 dirty、批2遊戲變動再設 dirty → 批次清除 + 整輪尾清除
    const transitionThenGame = await runDirtyScenario("xb-dirty-a", "transition", "game");
    expect(transitionThenGame.viewerInvalidations).toBe(2);
    expect(transitionThenGame.tags).toContain("channel:xb-dirty-a-0");
    // 批1轉換清 dirty、批2無變動 → 只清一次（dirty 確有被清掉）
    const transitionThenNone = await runDirtyScenario("xb-dirty-b", "transition", "none");
    expect(transitionThenNone.viewerInvalidations).toBe(1);
    // 批1遊戲變動設 dirty（無轉換不清）、批2無變動不可覆寫 dirty → 整輪尾清一次
    const gameThenNone = await runDirtyScenario("xb-dirty-c", "game", "none");
    expect(gameThenNone.viewerInvalidations).toBe(1);
  });

  // 第 1 頁變動後第 2 頁查詢失敗進外層 catch，dirty 清除不可被跳過
  describe("page-2 failure still invalidates dirty list cache (XE)", () => {
    async function runPage2Failure(
      prefix: string,
      firstKind: "game" | "transition"
    ): Promise<{ pageError: Error & { code: string }; tags: string[] }> {
      const rows = Array.from({ length: 500 }, (_, i) =>
        xbRow(`${prefix}-${String(i).padStart(3, "0")}`)
      );
      const streams = new Map(rows.map((r) => [r.twitchChannelId, xbStream(r.twitchChannelId)]));
      if (firstKind === "game") {
        streams.set(
          rows[0]!.twitchChannelId,
          xbStream(rows[0]!.twitchChannelId, { gameName: "Other" })
        );
      } else {
        streams.delete(rows[0]!.twitchChannelId);
      }
      const pageError = Object.assign(new Error("page2 down"), { code: "PAGE2_DOWN" });
      (prisma.channel.groupBy as jest.Mock).mockResolvedValue([
        { isLive: true, _count: { id: 501 } },
      ]);
      (prisma.channel.findMany as jest.Mock)
        .mockResolvedValueOnce(rows)
        .mockRejectedValueOnce(pageError);
      mockGetStreamsByUserIdsStrict.mockReset();
      mockGetStreamsByUserIdsStrict.mockImplementation(async (ids: string[]) =>
        ids.map((id) => streams.get(id)).filter(Boolean)
      );

      await updateLiveStatusFn();

      const tags = (cacheManager.invalidateTag as jest.Mock).mock.calls.map((c) => c[0] as string);
      return { pageError, tags };
    }

    it("遊戲變動設 dirty 後第 2 頁失敗：catch 仍清直播快照恰一次", async () => {
      const { pageError, tags } = await runPage2Failure("xe-page2-game", "game");

      expect(tags).toEqual(["channels:live-snapshot"]);
      expect(jobEntry("update-live-status")?.lastOutcome).toBe("partial");
      expect(jobEntry("update-live-status")?.lastSucceeded).toBe(500);
      expect(jobEntry("update-live-status")?.lastFailed).toBe(1);
      expect(jobEntry("update-live-status")?.lastError?.code).toBe("PAGE2_DOWN");
      expect(recordJobFailure).toHaveBeenCalledWith("update-live-status", pageError);
      expect(recordJobSuccess).not.toHaveBeenCalled();
    });

    it("下播轉換已於批次清 dirty 後第 2 頁失敗：catch 不再清第二次", async () => {
      const { tags } = await runPage2Failure("xe-page2-off", "transition");

      expect(tags).toEqual(["channels:live-snapshot", "channel:xe-page2-off-000"]);
      expect(jobEntry("update-live-status")?.lastOutcome).toBe("partial");
      expect(jobEntry("update-live-status")?.lastError?.code).toBe("PAGE2_DOWN");
    });

    it("catch 清除本身失敗只 warn，不掩蓋原錯誤也不拋", async () => {
      (cacheManager.invalidateTag as jest.Mock).mockRejectedValue(new Error("redis down"));

      const { pageError, tags } = await runPage2Failure("xe-page2-redis", "game");

      expect(tags).toEqual(["channels:live-snapshot"]);
      expect(logger.warn).toHaveBeenCalledWith(
        "Jobs",
        "失效追蹤頻道列表快取失敗",
        expect.any(Error)
      );
      expect(jobEntry("update-live-status")?.lastOutcome).toBe("partial");
      expect(jobEntry("update-live-status")?.lastSucceeded).toBe(500);
      expect(jobEntry("update-live-status")?.lastFailed).toBe(1);
      expect(jobEntry("update-live-status")?.lastError?.code).toBe("PAGE2_DOWN");
      expect(recordJobFailure).toHaveBeenCalledWith("update-live-status", pageError);
    });
  });
});
