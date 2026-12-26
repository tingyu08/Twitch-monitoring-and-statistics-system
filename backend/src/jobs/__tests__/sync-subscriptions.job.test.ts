jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn((_expr: string, cb: () => Promise<void>) => ({ cb })) },
  schedule: jest.fn((_expr: string, cb: () => Promise<void>) => ({ cb })),
}));

jest.mock("../../db/prisma", () => ({
  prisma: {
    streamer: { findMany: jest.fn() },
  },
}));

jest.mock("../../modules/streamer/revenue.service", () => ({
  revenueService: {
    syncSubscriptionSnapshot: jest.fn().mockResolvedValue(undefined),
    prewarmRevenueCache: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock("../../utils/revenue-sync-queue", () => ({
  revenueSyncQueue: {
    process: jest.fn(),
    add: jest.fn().mockResolvedValue("job-1"),
    getStatus: jest.fn().mockResolvedValue({
      queued: 0,
      processing: 0,
    }),
  },
}));

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { deleteRevenueCache: jest.fn().mockResolvedValue(undefined) },
}));

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn: () => unknown) => fn()),
}));
jest.mock("../../utils/job-circuit-breaker", () => ({
  shouldSkipForCircuitBreaker: jest.fn().mockReturnValue(false),
  recordJobSuccess: jest.fn(),
  recordJobFailure: jest.fn(),
}));

import cron from "node-cron";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { revenueSyncQueue } from "../../utils/revenue-sync-queue";
import { revenueService } from "../../modules/streamer/revenue.service";
import { cacheManager } from "../../utils/cache-manager";
import { getJobStatusSnapshot, resetJobStatusForTests } from "../../utils/job-status";

const jobEntry = (name: string) => getJobStatusSnapshot().find((j) => j.jobName === name);

import {
  shouldSkipForCircuitBreaker,
  recordJobFailure,
  recordJobSuccess,
} from "../../utils/job-circuit-breaker";

import {
  processRevenueSyncJob,
  startSyncSubscriptionsJob,
  __resetSyncSubscriptionsRetryForTesting,
} from "../sync-subscriptions.job";

startSyncSubscriptionsJob();
// processor 由 workers.ts 的 startWorkers() 註冊，import job 模組不註冊
const queueProcessor = (
  data: { streamerId: string },
  attempt: { isFinalAttempt: boolean } = { isFinalAttempt: false }
) => processRevenueSyncJob(data, revenueService, attempt);

describe("sync-subscriptions resilience", () => {
  const scheduleMock = cron.schedule as jest.Mock;
  const handler = scheduleMock.mock.calls[0][1] as () => Promise<void>;

  beforeEach(() => {
    jest.clearAllMocks();
    resetJobStatusForTests();
    __resetSyncSubscriptionsRetryForTesting();
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);
    (prisma.streamer.findMany as jest.Mock).mockResolvedValue([]);
    (revenueService.syncSubscriptionSnapshot as jest.Mock).mockResolvedValue(undefined);
  });

  it("skips run when circuit breaker is active", async () => {
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(true);

    await handler();

    expect(prisma.streamer.findMany).not.toHaveBeenCalled();
  });

  // 第 6 輪審查 DT：佇列已滿的 warn log 不得帶一般登入使用者的 displayName 明文
  it("does not log displayName when the queue rejects a job", async () => {
    (prisma.streamer.findMany as jest.Mock).mockResolvedValue([
      { id: "s1", displayName: "SecretDisplayName" },
    ]);
    (revenueSyncQueue.add as jest.Mock).mockResolvedValueOnce(null);

    await handler();

    const warnCalls = (logger.warn as jest.Mock).mock.calls.map((c) => String(c[1]));
    expect(warnCalls.some((m) => m.includes("佇列已滿"))).toBe(true);
    // WV：佇列滿被拒算 skipped，整輪 partial
    expect(jobEntry("sync-subscriptions")?.lastOutcome).toBe("partial");
    expect(jobEntry("sync-subscriptions")?.lastSkipped).toBe(1);
    expect(warnCalls.join("\n")).not.toContain("SecretDisplayName");
  });

  // 第 6 輪審查 HJ（GT regression）：getStatus 失敗不能跳過補跑排程
  it("still schedules retry when getStatus throws", async () => {
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");
    try {
      (prisma.streamer.findMany as jest.Mock).mockResolvedValue([
        { id: "s1", displayName: "Name" },
      ]);
      (revenueSyncQueue.add as jest.Mock).mockRejectedValueOnce(new Error("redis down"));
      (revenueSyncQueue.getStatus as jest.Mock).mockRejectedValueOnce(new Error("redis down"));

      await handler();

      expect(recordJobFailure).toHaveBeenCalled();
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 30 * 60 * 1000);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  // 第 6 輪審查 GS/GO：入列連線錯誤記 failure 不記 success
  it("records failure when enqueue throws", async () => {
    (prisma.streamer.findMany as jest.Mock).mockResolvedValue([{ id: "s1", displayName: "Name" }]);
    (revenueSyncQueue.add as jest.Mock).mockRejectedValueOnce(new Error("redis down"));

    await handler();

    expect(recordJobFailure).toHaveBeenCalled();
    expect(recordJobSuccess).not.toHaveBeenCalled();
    // WV：全部入列拋錯整輪 failure
    expect(jobEntry("sync-subscriptions")?.lastOutcome).toBe("failure");
    expect(jobEntry("sync-subscriptions")?.lastFailed).toBe(1);
  });

  it("getStatus 失敗但入列全成功仍記 success（WV：getStatus 只供 log）", async () => {
    (prisma.streamer.findMany as jest.Mock).mockResolvedValue([{ id: "s1", displayName: "Name" }]);
    (revenueSyncQueue.add as jest.Mock).mockResolvedValueOnce("job-1");
    (revenueSyncQueue.getStatus as jest.Mock).mockRejectedValueOnce(new Error("redis down"));

    await handler();

    expect(jobEntry("sync-subscriptions")?.lastOutcome).toBe("success");
    expect(jobEntry("sync-subscriptions")?.lastSucceeded).toBe(1);
  });

  // 第 6 輪審查 IC（HY regression）：熔斷跳過也要排補跑
  it("schedules catch-up when circuit breaker skips run (HY)", async () => {
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");
    try {
      (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(true);
      await handler();
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 30 * 60 * 1000);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  // 第 6 輪審查 IC（HY regression）：讀 DB 失敗也要排補跑
  it("schedules catch-up when findMany fails (HY)", async () => {
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");
    try {
      (prisma.streamer.findMany as jest.Mock).mockRejectedValueOnce(new Error("db down"));
      await handler();
      expect(recordJobFailure).toHaveBeenCalled();
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 30 * 60 * 1000);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  // 第 6 輪審查 IC：補跑不重複排程
  it("does not schedule duplicate catch-up (HY)", async () => {
    const setTimeoutSpy = jest.spyOn(global, "setTimeout");
    try {
      (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(true);
      await handler();
      await handler();
      const catchUpCalls = setTimeoutSpy.mock.calls.filter((c) => c[1] === 30 * 60 * 1000);
      expect(catchUpCalls).toHaveLength(1);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  // YY：findMany 卡住 30 秒逾時走 catch，記 failure 並排補跑，
  // 當天快照不靜默遺失
  it("schedules catch-up when findMany hangs past the read timeout (YY)", async () => {
    jest.useFakeTimers();
    try {
      (prisma.streamer.findMany as jest.Mock).mockReturnValue(new Promise(() => {}));
      const run = handler();
      await jest.advanceTimersByTimeAsync(40_000); // jitter 上限 8s + 唯讀逾時 30s
      await run;
      expect(jobEntry("sync-subscriptions")?.lastOutcome).toBe("failure");
      expect(recordJobFailure).toHaveBeenCalled();
      // 補跑 timer 已排（30 分鐘）；看門狗 20 分鐘已 disarm，
      // 推進 20 分鐘不應再記 JOB_STUCK
      await jest.advanceTimersByTimeAsync(20 * 60 * 1000);
      expect(jobEntry("sync-subscriptions")?.lastError?.code).not.toBe("JOB_STUCK");
    } finally {
      jest.useRealTimers();
    }
  });

  // 第 6 輪審查 LU：逾時後背景同步完成要補清收益快取
  it("clears revenue cache after background sync completes post-timeout (LU)", async () => {
    jest.useFakeTimers();
    try {
      const processor = queueProcessor;
      let resolveSync!: () => void;
      (revenueService.syncSubscriptionSnapshot as jest.Mock).mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSync = resolve;
          })
      );

      const pending = processor({ streamerId: "s-timeout" });
      const assertion = expect(pending).rejects.toThrow("Timeout after 60s");
      await jest.advanceTimersByTimeAsync(60_000);
      await assertion;
      expect(cacheManager.deleteRevenueCache).not.toHaveBeenCalled();

      resolveSync();
      await Promise.resolve();
      await Promise.resolve();
      expect(cacheManager.deleteRevenueCache).toHaveBeenCalledWith("s-timeout");
    } finally {
      jest.useRealTimers();
    }
  });

  // ZF：清快取卡住不可永久占住佇列 slot；逾時吞掉不 throw，
  // 不觸發整 job 重試重做已寫入快照
  it("releases slot when deleteRevenueCache hangs past post-sync timeout (ZF)", async () => {
    jest.useFakeTimers();
    try {
      (cacheManager.deleteRevenueCache as jest.Mock).mockImplementationOnce(
        () => new Promise<void>(() => {})
      );
      const pending = queueProcessor({ streamerId: "s-hang-delete" });
      const assertion = expect(pending).resolves.toBeUndefined();
      await jest.advanceTimersByTimeAsync(60_000);
      await assertion;
      expect(revenueService.prewarmRevenueCache).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "Jobs",
        expect.stringContaining("清快取/prewarm 超過")
      );
    } finally {
      jest.useRealTimers();
    }
  });

  // ZF：prewarm 卡住同理（best-effort 段總逾時）
  it("releases slot when prewarmRevenueCache hangs past post-sync timeout (ZF)", async () => {
    jest.useFakeTimers();
    try {
      (revenueService.prewarmRevenueCache as jest.Mock).mockImplementationOnce(
        () => new Promise<void>(() => {})
      );
      const pending = queueProcessor({ streamerId: "s-hang-prewarm" });
      const assertion = expect(pending).resolves.toBeUndefined();
      await jest.advanceTimersByTimeAsync(60_000);
      await assertion;
      expect(cacheManager.deleteRevenueCache).toHaveBeenCalledWith("s-hang-prewarm");
    } finally {
      jest.useRealTimers();
    }
  });

  // ZF：後段非逾時錯誤照舊往外拋走佇列重試（只吞自己的逾時）
  it("rethrows non-timeout post-sync errors (ZF)", async () => {
    (cacheManager.deleteRevenueCache as jest.Mock).mockRejectedValueOnce(
      new Error("cache exploded")
    );
    await expect(queueProcessor({ streamerId: "s-err" })).rejects.toThrow("cache exploded");
  });

  // AES（#68）：worker 實際成敗記 sync-subscriptions-worker，
  // producer 入列成功不代表快照成功
  it("records worker partial while retry pending, failure on final attempt (AES)", async () => {
    (revenueService.syncSubscriptionSnapshot as jest.Mock).mockRejectedValue(
      new Error("twitch down")
    );
    await expect(
      queueProcessor({ streamerId: "s-worker" }, { isFinalAttempt: false })
    ).rejects.toThrow("twitch down");
    expect(jobEntry("sync-subscriptions-worker")?.lastOutcome).toBe("partial");
    expect(jobEntry("sync-subscriptions-worker")?.lastFailed).toBe(0);

    await expect(
      queueProcessor({ streamerId: "s-worker" }, { isFinalAttempt: true })
    ).rejects.toThrow("twitch down");
    expect(jobEntry("sync-subscriptions-worker")?.lastOutcome).toBe("failure");
    expect(jobEntry("sync-subscriptions-worker")?.lastFailed).toBe(1);
    // producer 名稱未被 worker 覆寫
    expect(jobEntry("sync-subscriptions")?.lastOutcome).toBe("unknown");
  });

  it("records non-retryable worker errors as notFound without degrading (AES)", async () => {
    (revenueService.syncSubscriptionSnapshot as jest.Mock).mockRejectedValue(
      Object.assign(new Error("not affiliate"), { retryable: false })
    );
    await expect(
      queueProcessor({ streamerId: "s-viewer" }, { isFinalAttempt: true })
    ).rejects.toThrow("not affiliate");
    expect(jobEntry("sync-subscriptions-worker")?.lastOutcome).toBe("success");
    expect(jobEntry("sync-subscriptions-worker")?.lastNotFound).toBe(1);
    expect(jobEntry("sync-subscriptions-worker")?.lastFailed).toBe(0);
  });

  it("records worker success and does not downgrade after success (AES)", async () => {
    await queueProcessor({ streamerId: "s-ok" }, { isFinalAttempt: false });
    expect(jobEntry("sync-subscriptions-worker")?.lastOutcome).toBe("success");
    expect(jobEntry("sync-subscriptions-worker")?.lastSucceeded).toBe(1);
    (revenueService.syncSubscriptionSnapshot as jest.Mock).mockRejectedValueOnce(
      new Error("later fail")
    );
    await expect(queueProcessor({ streamerId: "s-ok" }, { isFinalAttempt: true })).rejects.toThrow(
      "later fail"
    );
    expect(jobEntry("sync-subscriptions-worker")?.lastOutcome).toBe("success");
    expect(jobEntry("sync-subscriptions-worker")?.lastFailed).toBe(0);
  });
});
