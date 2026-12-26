/**
 * YR：update-live-status 卡住防護測試（唯讀 withTimeout + 看門狗）。
 *
 * isRunning 是模組層變數：卡住的測試若沒釋放會污染同檔其他測試，
 * 每支都在 finally 釋放 pending promise，afterEach 還原真實計時器。
 * mock 註冊比照 update-live-status.job.test.ts（動態 import helix
 * service 需 jest.mock + unstable_mockModule 雙註冊）。
 */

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

const mockGetStreamsByUserIdsStrict = jest.fn();
const mockTwitchHelixModule = () => ({
  twurpleHelixService: {
    getStreamsByUserIdsStrict: (...args: unknown[]) => mockGetStreamsByUserIdsStrict(...args),
  },
});
jest.mock("../../services/twitch-helix.service", () => mockTwitchHelixModule());
if (typeof (jest as any).unstable_mockModule === "function") {
  (jest as any).unstable_mockModule("../../services/twitch-helix.service", mockTwitchHelixModule);
}

jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (...args: unknown[]) => args,
    join: (arr: unknown[]) => arr,
  },
}));

import { updateLiveStatusFn } from "../update-live-status.job";
import { cacheManager } from "../../utils/cache-manager";
import { prisma, isConnectionReady, warmupConnection } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { retryDatabaseOperation } from "../../utils/db-retry";
import { runWithWriteGuard } from "../../utils/job-write-guard";
import { shouldSkipForCircuitBreaker } from "../../utils/job-circuit-breaker";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

const jobEntry = (name: string) => getJobStatusSnapshot().find((j) => j.jobName === name);
const never = () => new Promise<never>(() => {});

describe("updateLiveStatusFn stuck-run protection (YR)", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    resetJobStatusForTests();
    (retryDatabaseOperation as jest.Mock).mockImplementation((fn: () => unknown) => fn());
    (runWithWriteGuard as jest.Mock).mockImplementation((_key: string, fn: () => unknown) => fn());
    (isConnectionReady as jest.Mock).mockReturnValue(true);
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue([]);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
    (prisma.channel.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
    (cacheManager.invalidateTag as jest.Mock).mockResolvedValue(0);
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);
    mockGetStreamsByUserIdsStrict.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("never-returning groupBy times out at 30s and next run can proceed", async () => {
    jest.useFakeTimers();
    (prisma.channel.groupBy as jest.Mock).mockReturnValueOnce(never());

    const pending = updateLiveStatusFn();
    await jest.advanceTimersByTimeAsync(30 * 1000);
    await pending;

    expect(jobEntry("update-live-status")?.lastOutcome).toBe("failure");
    expect(jobEntry("update-live-status")?.lastError?.name).toBe("TimeoutError");

    // 下一輪可跑（groupBy 回空清單記 success）
    await updateLiveStatusFn();
    expect(jobEntry("update-live-status")?.lastOutcome).toBe("success");
  });

  it("never-returning findMany page times out at 30s and next run can proceed", async () => {
    jest.useFakeTimers();
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue([{ isLive: true, _count: { id: 1 } }]);
    (prisma.channel.findMany as jest.Mock).mockReturnValueOnce(never());

    const pending = updateLiveStatusFn();
    await jest.advanceTimersByTimeAsync(30 * 1000);
    await pending;

    expect(jobEntry("update-live-status")?.lastOutcome).toBe("failure");
    expect(jobEntry("update-live-status")?.lastError?.name).toBe("TimeoutError");

    const groupByCalls = (prisma.channel.groupBy as jest.Mock).mock.calls.length;
    await updateLiveStatusFn();
    expect((prisma.channel.groupBy as jest.Mock).mock.calls.length).toBe(groupByCalls + 1);
  });

  it("never-returning warmup times out at 30s and next run can proceed", async () => {
    jest.useFakeTimers();
    (isConnectionReady as jest.Mock).mockReturnValue(false);
    (warmupConnection as jest.Mock).mockReturnValueOnce(never());

    const pending = updateLiveStatusFn();
    await jest.advanceTimersByTimeAsync(30 * 1000);
    await pending;

    expect(warmupConnection).toHaveBeenCalledWith(1, 5000);
    expect(jobEntry("update-live-status")?.lastOutcome).toBe("failure");
    expect(jobEntry("update-live-status")?.lastError?.name).toBe("TimeoutError");

    (isConnectionReady as jest.Mock).mockReturnValue(true);
    await updateLiveStatusFn();
    expect(jobEntry("update-live-status")?.lastOutcome).toBe("success");
  });

  it("stuck write is reported by watchdog without releasing the run", async () => {
    const startedAt = new Date("2026-12-01T10:00:00.000Z");
    const channelRow = (n: number) => ({
      id: `c${n}`,
      twitchChannelId: `tw-${n}`,
      channelName: `name-${n}`,
      isLive: true,
      lastLiveCheckAt: new Date(),
      currentViewerCount: 100,
      currentTitle: "Title",
      currentGameName: "Game",
      currentStreamStartedAt: startedAt,
    });
    // 先以真實計時器暖身一輪，讓動態 import helix service 先完成，
    // 之後 fake timers 才推進得到批次處理
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue([{ isLive: true, _count: { id: 1 } }]);
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([channelRow(1)]);
    mockGetStreamsByUserIdsStrict.mockResolvedValueOnce([
      { userId: "tw-1", viewerCount: 100, title: "Title", gameName: "Game", startedAt },
    ]);
    await updateLiveStatusFn();
    resetJobStatusForTests();
    (logger.error as jest.Mock).mockClear();
    (prisma.$executeRaw as jest.Mock).mockClear();

    jest.useFakeTimers();
    // 101 個 live 頻道 -> API 批次 100+1；viewerCount 全變動走寫入，
    // AEK 起整批一句 UPDATE：第一批成功、第二批的寫入卡住，
    // 確保看門狗觸發時已有成功寫入（殺 succeeded 用 processed 推算的變異）
    const rows = Array.from({ length: 101 }, (_, i) => channelRow(i + 1));
    (prisma.channel.groupBy as jest.Mock).mockResolvedValue([
      { isLive: true, _count: { id: 101 } },
    ]);
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce(rows);
    mockGetStreamsByUserIdsStrict.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({
        userId: id,
        viewerCount: 999,
        title: "Title",
        gameName: "Game",
        startedAt,
      }))
    );
    let release!: (v: number) => void;
    let executeRawCalls = 0;
    (prisma.$executeRaw as jest.Mock).mockImplementation(() => {
      executeRawCalls++;
      if (executeRawCalls === 2) {
        return new Promise<number>((res) => {
          release = res;
        });
      }
      return Promise.resolve(1);
    });

    const pending = updateLiveStatusFn();
    try {
      for (let i = 0; i < 50 && executeRawCalls < 2; i++) {
        await jest.advanceTimersByTimeAsync(1000);
      }
      expect(executeRawCalls).toBe(2);

      jest.advanceTimersByTime(150 * 1000);
      expect(jobEntry("update-live-status")?.lastOutcome).toBe("failure");
      expect(jobEntry("update-live-status")?.lastSucceeded).toBe(0);
      expect(jobEntry("update-live-status")?.lastError?.code).toBe("JOB_STUCK");
      const errorText = (logger.error as jest.Mock).mock.calls.map((c) => c[1]).join("\n");
      expect(errorText).toContain("疑似卡住");

      // 不強制釋放：重入被 isRunning 擋下、不重跑查詢
      const groupByCalls = (prisma.channel.groupBy as jest.Mock).mock.calls.length;
      await updateLiveStatusFn();
      expect((prisma.channel.groupBy as jest.Mock).mock.calls.length).toBe(groupByCalls);
    } finally {
      release(1);
    }
    await jest.advanceTimersByTimeAsync(1000);
    await pending;
    // 只是慢：本輪自己的紀錄覆寫看門狗誤報
    expect(jobEntry("update-live-status")?.lastOutcome).toBe("success");
  });

  it("watchdog does not fire after a normal run completes", async () => {
    jest.useFakeTimers();
    await updateLiveStatusFn();
    jest.advanceTimersByTime(10 * 60 * 1000);

    expect(jobEntry("update-live-status")?.lastOutcome).toBe("success");
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("circuit-breaker skip does not arm the watchdog", async () => {
    jest.useFakeTimers();
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(true);

    await updateLiveStatusFn();
    jest.advanceTimersByTime(10 * 60 * 1000);

    expect(jobEntry("update-live-status")?.lastOutcome).toBe("unknown");
    expect(logger.error).not.toHaveBeenCalled();
  });
});
