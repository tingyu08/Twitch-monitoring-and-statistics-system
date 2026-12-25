jest.mock("../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    listenerInstance: {
      upsert: jest.fn(),
      delete: jest.fn(),
      update: jest.fn(),
      findMany: jest.fn(),
      deleteMany: jest.fn(),
    },
    channelListenerLock: {
      create: jest.fn(),
      updateMany: jest.fn(),
      deleteMany: jest.fn(),
      findMany: jest.fn(),
    },
  },
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { DistributedListenerCoordinator } from "../distributed-coordinator";

const mockedPrisma = prisma as unknown as {
  $queryRaw: jest.Mock;
  listenerInstance: {
    upsert: jest.Mock;
    delete: jest.Mock;
    update: jest.Mock;
    findMany: jest.Mock;
    deleteMany: jest.Mock;
  };
  channelListenerLock: {
    create: jest.Mock;
    updateMany: jest.Mock;
    deleteMany: jest.Mock;
    findMany: jest.Mock;
  };
};

describe("DistributedListenerCoordinator", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedPrisma.$queryRaw.mockResolvedValue([{ ping: 1 }]);
    mockedPrisma.listenerInstance.upsert.mockResolvedValue({});
    mockedPrisma.listenerInstance.delete.mockResolvedValue({});
    mockedPrisma.listenerInstance.update.mockResolvedValue({});
    mockedPrisma.listenerInstance.findMany.mockResolvedValue([]);
    mockedPrisma.listenerInstance.deleteMany.mockResolvedValue({ count: 0 });
    mockedPrisma.channelListenerLock.create.mockResolvedValue({});
    mockedPrisma.channelListenerLock.updateMany.mockResolvedValue({ count: 0 });
    mockedPrisma.channelListenerLock.deleteMany.mockResolvedValue({ count: 0 });
    mockedPrisma.channelListenerLock.findMany.mockResolvedValue([]);
  });

  describe("lifecycle", () => {
    it("start is idempotent and skips duplicate setup", async () => {
      const coordinator = new DistributedListenerCoordinator();

      await coordinator.start();
      await coordinator.start();

      expect(mockedPrisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(mockedPrisma.listenerInstance.upsert).toHaveBeenCalled(); // register + 立即心跳 upsert

      await coordinator.stop();
    });

    it("start throws when database check fails", async () => {
      const coordinator = new DistributedListenerCoordinator();
      const err = new Error("db down");
      mockedPrisma.$queryRaw.mockRejectedValueOnce(err);

      await expect(coordinator.start()).rejects.toThrow("db down");
      expect(mockedPrisma.listenerInstance.upsert).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        "DistributedCoordinator",
        "Database connection failed",
        err
      );
    });

    it("stop is a no-op when coordinator was never started", async () => {
      const coordinator = new DistributedListenerCoordinator();

      await coordinator.stop();

      expect(mockedPrisma.channelListenerLock.deleteMany).not.toHaveBeenCalled();
      expect(mockedPrisma.listenerInstance.deleteMany).not.toHaveBeenCalled();
    });

    it("stop releases all channels and unregisters the instance", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;

      coordinator.isStarted = true;
      coordinator.acquiredChannels.add("alpha");
      coordinator.acquiredChannels.add("beta");
      coordinator.heartbeatInterval = setInterval(() => {}, 1000);

      await coordinator.stop();

      expect(coordinator.getAcquiredChannels()).toEqual([]);
      // ZN：刪除帶 lastHeartbeat lte 條件，防晚到刪新鎖/新註冊列
      expect(mockedPrisma.channelListenerLock.deleteMany).toHaveBeenCalledWith({
        where: {
          instanceId: coordinator.getInstanceId(),
          channelId: { in: ["alpha", "beta"] },
          lastHeartbeat: { lte: expect.any(Date) },
        },
      });
      expect(mockedPrisma.listenerInstance.deleteMany).toHaveBeenCalledWith({
        where: {
          instanceId: coordinator.getInstanceId(),
          lastHeartbeat: { lte: expect.any(Date) },
        },
      });
      expect(coordinator.heartbeatInterval).toBeNull();
    });
  });

  describe("tryAcquireChannel", () => {
    it("returns true immediately when channel is already acquired", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.isStarted = true;
      coordinator.acquiredChannels.add("alpha");

      const acquired = await coordinator.tryAcquireChannel("alpha");

      expect(acquired).toBe(true);
      expect(mockedPrisma.channelListenerLock.create).not.toHaveBeenCalled();
    });

    it("returns false when instance channel count reaches the max limit", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.isStarted = true;

      for (let i = 0; i < 80; i += 1) {
        coordinator.acquiredChannels.add(`ch-${i}`);
      }

      const acquired = await coordinator.tryAcquireChannel("overflow");

      expect(acquired).toBe(false);
      expect(mockedPrisma.channelListenerLock.create).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
    });

    it("acquires lock via conditional upsert and tracks channel", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.isStarted = true;

      const acquired = await coordinator.tryAcquireChannel("alpha");

      expect(acquired).toBe(true);
      const sql = (mockedPrisma.$queryRaw.mock.calls[0][0] as string[]).join(" ");
      expect(sql).toContain("ON CONFLICT");
      expect(sql).toContain('"lastHeartbeat" <');
      // ZN：晚到的自有分支不可把較新的續約心跳改舊
      expect(sql).toContain("GREATEST");
      expect(coordinator.getAcquiredChannels()).toContain("alpha");
    });

    it("takes over stale lock via conditional upsert", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.isStarted = true;
      mockedPrisma.$queryRaw.mockResolvedValueOnce([{ id: "lock-1" }]);

      const acquired = await coordinator.tryAcquireChannel("alpha");

      expect(acquired).toBe(true);
      expect(coordinator.getAcquiredChannels()).toContain("alpha");
    });

    it("returns false when lock held by another instance", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.isStarted = true;
      mockedPrisma.$queryRaw.mockResolvedValueOnce([]);

      const acquired = await coordinator.tryAcquireChannel("alpha");

      expect(acquired).toBe(false);
      expect(coordinator.getAcquiredChannels()).toEqual([]);
    });

    it("returns false when lock operations fail unexpectedly", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.isStarted = true;
      mockedPrisma.$queryRaw.mockRejectedValueOnce(new Error("db timeout"));

      const acquired = await coordinator.tryAcquireChannel("alpha");

      expect(acquired).toBe(false);
      expect(coordinator.getAcquiredChannels()).toEqual([]);
      // VK（ERR-6）：取鎖錯誤要有節流 warn，不可完全無 log
      expect(logger.warn).toHaveBeenCalledWith(
        "DistributedCoordinator",
        expect.stringContaining("Failed to acquire lock for channel alpha"),
        expect.any(Error)
      );

      // 60 秒內第二次錯誤被節流抑制，不再 warn
      (logger.warn as jest.Mock).mockClear();
      mockedPrisma.$queryRaw.mockRejectedValueOnce(new Error("db timeout again"));
      await coordinator.tryAcquireChannel("alpha");
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("handles tryAcquireChannel errors when acquireLock throws", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.isStarted = true;
      coordinator.acquireLock = jest.fn().mockRejectedValue(new Error("boom"));

      const acquired = await coordinator.tryAcquireChannel("alpha");

      expect(acquired).toBe(false);
      expect(logger.error).toHaveBeenCalledWith(
        "DistributedCoordinator",
        "Failed to acquire channel: alpha",
        expect.any(Error)
      );
    });
  });

  describe("releaseChannel", () => {
    it("releases owned channel lock and removes local tracking", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");

      await coordinator.releaseChannel("alpha");

      expect(mockedPrisma.channelListenerLock.deleteMany).toHaveBeenCalledWith({
        where: {
          channelId: "alpha",
          instanceId: coordinator.getInstanceId(),
          lastHeartbeat: { lte: expect.any(Date) },
        },
      });
      expect(coordinator.getAcquiredChannels()).toEqual([]);
    });

    it("logs and drops local channel when releaseLock throws (MS)", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.releaseLock = jest.fn().mockRejectedValue(new Error("release failed"));

      await coordinator.releaseChannel("alpha");

      expect(coordinator.getAcquiredChannels()).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith(
        "DistributedCoordinator",
        "Failed to release channel: alpha",
        expect.any(Error)
      );
    });
  });

  describe("status queries", () => {
    it("maps instance health based on heartbeat timeout", async () => {
      const coordinator = new DistributedListenerCoordinator();
      const now = Date.now();
      mockedPrisma.listenerInstance.findMany.mockResolvedValueOnce([
        {
          instanceId: "healthy-1",
          channelCount: 2,
          lastHeartbeat: new Date(now - 10_000),
        },
        {
          instanceId: "stale-1",
          channelCount: 1,
          lastHeartbeat: new Date(now - 90_000),
        },
      ]);

      const result = await coordinator.getAllInstances();

      expect(result).toEqual([
        expect.objectContaining({ instanceId: "healthy-1", isHealthy: true }),
        expect.objectContaining({ instanceId: "stale-1", isHealthy: false }),
      ]);
    });

    // ZW：失敗 throw，不再回 [] 假裝沒有實例（管理頁 500 明確呈現）
    it("throws when getAllInstances fails", async () => {
      const coordinator = new DistributedListenerCoordinator();
      mockedPrisma.listenerInstance.findMany.mockRejectedValueOnce(new Error("db failed"));

      await expect(coordinator.getAllInstances()).rejects.toThrow("db failed");
    });

    it("getAllInstances 永不返回：5 秒逾時 throw（ZW）", async () => {
      jest.useFakeTimers();
      try {
        const coordinator = new DistributedListenerCoordinator();
        mockedPrisma.listenerInstance.findMany.mockImplementationOnce(
          () => new Promise(() => undefined)
        );

        const pending = coordinator.getAllInstances();
        const assertion = expect(pending).rejects.toThrow("getAllInstances timed out");
        await jest.advanceTimersByTimeAsync(5_000);
        await assertion;
      } finally {
        jest.useRealTimers();
      }
    });

    it("returns channel lock details", async () => {
      const coordinator = new DistributedListenerCoordinator();
      const now = new Date();
      mockedPrisma.channelListenerLock.findMany.mockResolvedValueOnce([
        {
          channelId: "alpha",
          instanceId: "inst-1",
          lastHeartbeat: now,
          acquiredAt: now,
        },
      ]);

      const result = await coordinator.getChannelLocks();

      expect(result).toEqual([
        {
          channelId: "alpha",
          instanceId: "inst-1",
          lastHeartbeat: now,
          acquiredAt: now,
        },
      ]);
    });

    // ZW：失敗 throw，不再回 [] 假裝沒有鎖
    it("throws when getChannelLocks fails", async () => {
      const coordinator = new DistributedListenerCoordinator();
      mockedPrisma.channelListenerLock.findMany.mockRejectedValueOnce(new Error("db failed"));

      await expect(coordinator.getChannelLocks()).rejects.toThrow("db failed");
    });

    it("getChannelLocks 永不返回：5 秒逾時 throw（ZW）", async () => {
      jest.useFakeTimers();
      try {
        const coordinator = new DistributedListenerCoordinator();
        mockedPrisma.channelListenerLock.findMany.mockImplementationOnce(
          () => new Promise(() => undefined)
        );

        const pending = coordinator.getChannelLocks();
        const assertion = expect(pending).rejects.toThrow("getChannelLocks timed out");
        await jest.advanceTimersByTimeAsync(5_000);
        await assertion;
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe("heartbeat and cleanup", () => {
    it("heartbeat updates instance and lock heartbeats and triggers cleanup when due", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;

      coordinator.acquiredChannels.add("alpha");
      coordinator.lastCleanupAt = 0;

      const cleanupSpy = jest
        .spyOn(
          coordinator as unknown as { cleanupExpiredLocks: () => Promise<void> },
          "cleanupExpiredLocks"
        )
        .mockResolvedValue(undefined);

      await (
        coordinator as unknown as { performHeartbeat: () => Promise<void> }
      ).performHeartbeat();

      expect(mockedPrisma.listenerInstance.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { instanceId: coordinator.getInstanceId() },
          update: expect.objectContaining({ channelCount: 1 }),
        })
      );
      expect(mockedPrisma.channelListenerLock.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            instanceId: coordinator.getInstanceId(),
            channelId: { in: ["alpha"] },
          }),
        })
      );
      expect(cleanupSpy).toHaveBeenCalledTimes(1);
      expect(coordinator.lastCleanupAt).toBeGreaterThan(0);
    });

    it("heartbeat skips lock update and cleanup when no channels and not due", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;

      coordinator.lastCleanupAt = Date.now();

      const cleanupSpy = jest
        .spyOn(
          coordinator as unknown as { cleanupExpiredLocks: () => Promise<void> },
          "cleanupExpiredLocks"
        )
        .mockResolvedValue(undefined);

      await (
        coordinator as unknown as { performHeartbeat: () => Promise<void> }
      ).performHeartbeat();

      expect(mockedPrisma.channelListenerLock.updateMany).not.toHaveBeenCalled();
      expect(cleanupSpy).not.toHaveBeenCalled();
    });

    it("heartbeat instance failure does not block lock renewal (MA)", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.lastCleanupAt = Date.now();
      const err = new Error("heartbeat failed");
      mockedPrisma.listenerInstance.upsert.mockRejectedValueOnce(err);
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 1 });

      await coordinator.performHeartbeat();

      expect(logger.error).toHaveBeenCalledWith(
        "DistributedCoordinator",
        "Instance heartbeat failed",
        err
      );
      expect(mockedPrisma.channelListenerLock.updateMany).toHaveBeenCalled();
      expect(coordinator.getAcquiredChannels()).toEqual(["alpha"]);
    });

    it("heartbeat detects lost lock, reacquire fails, fires onLockLost (MA)", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.isStarted = true;
      coordinator.acquiredChannels.add("alpha");
      coordinator.acquireGenerations.set("alpha", 1);
      coordinator.lastCleanupAt = Date.now();
      const lost: string[] = [];
      coordinator.setOnLockLost((ch: string) => lost.push(ch));
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 0 });
      mockedPrisma.channelListenerLock.findMany.mockResolvedValueOnce([]);
      mockedPrisma.$queryRaw.mockResolvedValueOnce([]);

      await coordinator.performHeartbeat();

      expect(coordinator.getAcquiredChannels()).toEqual([]);
      expect(lost).toEqual(["alpha"]);
    });

    it("heartbeat reacquire DB error keeps channel, no onLockLost (MG)", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.isStarted = true;
      coordinator.acquiredChannels.add("alpha");
      coordinator.acquireGenerations.set("alpha", 1);
      coordinator.lastCleanupAt = Date.now();
      const lost: string[] = [];
      coordinator.setOnLockLost((ch: string) => lost.push(ch));
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 0 });
      mockedPrisma.channelListenerLock.findMany.mockResolvedValueOnce([]);
      mockedPrisma.$queryRaw.mockRejectedValueOnce(new Error("db down"));

      await coordinator.performHeartbeat();

      expect(coordinator.getAcquiredChannels()).toEqual(["alpha"]);
      expect(lost).toEqual([]);
    });

    // 第 6 輪審查 XB（WZ 殘餘）：遺失判定時已 stopping，中止心跳且
    // 跳過到期 cleanup（即使 cleanup 已到期），不重搶、不觸發 onLockLost。
    it("heartbeat stopping on a lost lock skips cleanup (XB)", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.acquireGenerations.set("alpha", 1);
      coordinator.stopping = true;
      coordinator.lastCleanupAt = 0;
      const lost: string[] = [];
      coordinator.setOnLockLost((ch: string) => lost.push(ch));
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 0 });
      mockedPrisma.channelListenerLock.findMany.mockResolvedValueOnce([]);
      const cleanupSpy = jest
        .spyOn(
          coordinator as unknown as { cleanupExpiredLocks: () => Promise<void> },
          "cleanupExpiredLocks"
        )
        .mockResolvedValue(undefined);

      await coordinator.performHeartbeat();

      expect(cleanupSpy).not.toHaveBeenCalled();
      expect(coordinator.lastCleanupAt).toBe(0);
      expect(mockedPrisma.$queryRaw).not.toHaveBeenCalled();
      expect(lost).toEqual([]);
      expect(coordinator.getAcquiredChannels()).toEqual(["alpha"]);
    });

    // 第 6 輪審查 XB：stopping 在重搶期間才發生時，放掉剛搶回的鎖，
    // 且 cleanup 照跑（WZ：不可事後改判 this.stopping 跳過 cleanup；
    // 這是最後一個頻道的現況語意，不是「stopping 一律跳過」通則）。
    it("heartbeat stopping during reacquire releases the lock and still cleans up (XB)", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.acquireGenerations.set("alpha", 1);
      coordinator.lastCleanupAt = 0;
      const lost: string[] = [];
      coordinator.setOnLockLost((ch: string) => lost.push(ch));
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 0 });
      mockedPrisma.channelListenerLock.findMany.mockResolvedValueOnce([]);
      mockedPrisma.$queryRaw.mockImplementationOnce(async () => {
        coordinator.stopping = true;
        return [{ id: "lock-1" }];
      });
      const cleanupSpy = jest
        .spyOn(
          coordinator as unknown as { cleanupExpiredLocks: () => Promise<void> },
          "cleanupExpiredLocks"
        )
        .mockResolvedValue(undefined);

      await coordinator.performHeartbeat();

      expect(mockedPrisma.channelListenerLock.deleteMany).toHaveBeenCalledTimes(1);
      expect(mockedPrisma.channelListenerLock.deleteMany).toHaveBeenCalledWith({
        where: {
          channelId: "alpha",
          instanceId: coordinator.getInstanceId(),
          lastHeartbeat: { lte: expect.any(Date) },
        },
      });
      expect(cleanupSpy).toHaveBeenCalledTimes(1);
      expect(coordinator.lastCleanupAt).toBeGreaterThan(0);
      expect(lost).toEqual([]);
    });

    // 第 6 輪審查 XB（WZ 註解）：鎖續約拋錯記 log 後 cleanup 照跑，
    // 不可因 renewChannelLocks 例外整段跳過。
    it("heartbeat lock renewal failure still runs cleanup (XB)", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.lastCleanupAt = 0;
      const err = new Error("renew failed");
      mockedPrisma.channelListenerLock.updateMany.mockRejectedValueOnce(err);
      const cleanupSpy = jest
        .spyOn(
          coordinator as unknown as { cleanupExpiredLocks: () => Promise<void> },
          "cleanupExpiredLocks"
        )
        .mockResolvedValue(undefined);

      await coordinator.performHeartbeat();

      expect(logger.error).toHaveBeenCalledWith(
        "DistributedCoordinator",
        "Lock heartbeat failed",
        err
      );
      expect(cleanupSpy).toHaveBeenCalledTimes(1);
      expect(coordinator.getAcquiredChannels()).toEqual(["alpha"]);
    });

    it("tryAcquire refuses before start (MA)", async () => {
      const coordinator = new DistributedListenerCoordinator();
      await expect(coordinator.tryAcquireChannel("alpha")).resolves.toBe(false);
      expect(mockedPrisma.$queryRaw).not.toHaveBeenCalled();
    });

    it("cleanupExpiredLocks removes stale locks/instances and logs cleanup count", async () => {
      const coordinator = new DistributedListenerCoordinator();
      mockedPrisma.channelListenerLock.deleteMany.mockResolvedValueOnce({ count: 3 });

      await (
        coordinator as unknown as { cleanupExpiredLocks: () => Promise<void> }
      ).cleanupExpiredLocks();

      expect(mockedPrisma.channelListenerLock.deleteMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            lastHeartbeat: {
              lt: expect.any(Date),
            },
          },
        })
      );
      expect(mockedPrisma.listenerInstance.deleteMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            lastHeartbeat: {
              lt: expect.any(Date),
            },
          },
        })
      );
      expect(logger.info).toHaveBeenCalledWith(
        "DistributedCoordinator",
        "Cleaned up 3 expired channel locks"
      );
    });

    it("cleanupExpiredLocks swallows errors", async () => {
      const coordinator = new DistributedListenerCoordinator();
      mockedPrisma.channelListenerLock.deleteMany.mockRejectedValueOnce(
        new Error("cleanup failed")
      );

      await expect(
        (
          coordinator as unknown as { cleanupExpiredLocks: () => Promise<void> }
        ).cleanupExpiredLocks()
      ).resolves.toBeUndefined();
    });
  });

  // ZN：心跳每段 5 秒逾時、重搶預算/錯誤即停、release 逾時。
  // 不做時間式 fencing：DB 中斷期間保留頻道，恢復後心跳判定遺失。
  describe("heartbeat timeouts (ZN)", () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("renew 永不返回：5 秒逾時重試一次，再逾時跳過其餘段且下一輪可恢復", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.lastCleanupAt = 0;
      mockedPrisma.channelListenerLock.updateMany
        .mockImplementationOnce(() => new Promise(() => undefined))
        .mockImplementationOnce(() => new Promise(() => undefined));

      const heartbeat = coordinator.performHeartbeat();
      await jest.advanceTimersByTimeAsync(5_000);
      // 第一次逾時立即重試
      expect(mockedPrisma.channelListenerLock.updateMany).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(5_000);
      await heartbeat;

      // 跳過 instance/cleanup，避免被放棄查詢逐段占池；頻道保留不 fence
      expect(mockedPrisma.listenerInstance.upsert).not.toHaveBeenCalled();
      expect(mockedPrisma.channelListenerLock.deleteMany).not.toHaveBeenCalled();
      expect(coordinator.getAcquiredChannels()).toEqual(["alpha"]);
      expect(coordinator.heartbeatInFlight).toBe(false);

      // DB 恢復後下一輪心跳正常續約
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 1 });
      await coordinator.performHeartbeat();
      expect(mockedPrisma.listenerInstance.upsert).toHaveBeenCalled();
      expect(coordinator.getAcquiredChannels()).toEqual(["alpha"]);
    });

    it("renew 逾時重試成功：其餘段照跑", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.lastCleanupAt = Date.now();
      mockedPrisma.channelListenerLock.updateMany
        .mockImplementationOnce(() => new Promise(() => undefined))
        .mockResolvedValueOnce({ count: 1 });

      const heartbeat = coordinator.performHeartbeat();
      await jest.advanceTimersByTimeAsync(5_000);
      await heartbeat;

      expect(mockedPrisma.channelListenerLock.updateMany).toHaveBeenCalledTimes(2);
      expect(mockedPrisma.listenerInstance.upsert).toHaveBeenCalled();
      expect(coordinator.getAcquiredChannels()).toEqual(["alpha"]);
    });

    it("instance upsert 永不返回：5 秒逾時跳過 cleanup", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.lastCleanupAt = 0;
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 1 });
      mockedPrisma.listenerInstance.upsert.mockImplementationOnce(
        () => new Promise(() => undefined)
      );

      const heartbeat = coordinator.performHeartbeat();
      await jest.advanceTimersByTimeAsync(5_000);
      await heartbeat;

      expect(logger.error).toHaveBeenCalledWith(
        "DistributedCoordinator",
        "Instance heartbeat failed",
        expect.objectContaining({ message: "instance heartbeat timed out" })
      );
      expect(mockedPrisma.channelListenerLock.deleteMany).not.toHaveBeenCalled();
    });

    it("重搶遇 DB error 即停，不逐台等待；其餘段照跑", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.acquiredChannels.add("beta");
      coordinator.lastCleanupAt = Date.now();
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 0 });
      mockedPrisma.channelListenerLock.findMany.mockResolvedValueOnce([]);
      mockedPrisma.$queryRaw.mockRejectedValueOnce(new Error("db down"));

      await coordinator.performHeartbeat();

      expect(mockedPrisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(coordinator.getAcquiredChannels()).toEqual(["alpha", "beta"]);
      expect(mockedPrisma.listenerInstance.upsert).toHaveBeenCalled();
    });

    it("重搶逾時：跳過其餘段，頻道保留", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.lastCleanupAt = 0;
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 0 });
      mockedPrisma.channelListenerLock.findMany.mockResolvedValueOnce([]);
      mockedPrisma.$queryRaw.mockImplementationOnce(() => new Promise(() => undefined));

      const heartbeat = coordinator.performHeartbeat();
      await jest.advanceTimersByTimeAsync(5_000);
      await heartbeat;

      expect(mockedPrisma.listenerInstance.upsert).not.toHaveBeenCalled();
      expect(coordinator.getAcquiredChannels()).toEqual(["alpha"]);
    });

    it("重搶超過總預算：剩餘頻道留下一輪", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      for (const ch of ["alpha", "beta", "gamma"]) coordinator.acquiredChannels.add(ch);
      coordinator.lastCleanupAt = Date.now();
      const lost: string[] = [];
      coordinator.setOnLockLost((ch: string) => lost.push(ch));
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 0 });
      mockedPrisma.channelListenerLock.findMany.mockResolvedValueOnce([]);
      // 每台重搶花 6 秒且回 held，第三台開始前已超過 10 秒預算
      mockedPrisma.$queryRaw.mockImplementation(async () => {
        jest.setSystemTime(Date.now() + 6_000);
        return [];
      });

      await coordinator.performHeartbeat();

      expect(mockedPrisma.$queryRaw).toHaveBeenCalledTimes(2);
      expect(lost).toEqual(["alpha", "beta"]);
      expect(coordinator.getAcquiredChannels()).toEqual(["gamma"]);
    });

    it("重搶期間世代不同（已被重新取得）不刪新鎖", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.acquireGenerations.set("alpha", 1);
      coordinator.lastCleanupAt = Date.now();
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 0 });
      mockedPrisma.channelListenerLock.findMany.mockResolvedValueOnce([]);
      mockedPrisma.$queryRaw.mockImplementationOnce(async () => {
        coordinator.acquireGenerations.set("alpha", 99);
        return [{ id: "lock-1" }];
      });

      await coordinator.performHeartbeat();

      expect(mockedPrisma.channelListenerLock.deleteMany).not.toHaveBeenCalled();
      expect(coordinator.getAcquiredChannels()).toEqual(["alpha"]);
      expect(coordinator.acquireGenerations.get("alpha")).toBe(99);
    });

    it("DB 中斷保留頻道，恢復後發現被接管才 onLockLost（不 fence）", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      coordinator.acquireGenerations.set("alpha", 1);
      coordinator.lastCleanupAt = Date.now();
      const lost: string[] = [];
      coordinator.setOnLockLost((ch: string) => lost.push(ch));

      // 中斷輪：續約失敗，保留頻道不退出
      mockedPrisma.channelListenerLock.updateMany.mockRejectedValueOnce(new Error("db down"));
      await coordinator.performHeartbeat();
      expect(coordinator.getAcquiredChannels()).toEqual(["alpha"]);
      expect(lost).toEqual([]);

      // 恢復輪：鎖已被接管，重搶 held，觸發遺失
      mockedPrisma.channelListenerLock.updateMany.mockResolvedValueOnce({ count: 0 });
      mockedPrisma.channelListenerLock.findMany.mockResolvedValueOnce([]);
      mockedPrisma.$queryRaw.mockResolvedValueOnce([]);
      await coordinator.performHeartbeat();
      expect(coordinator.getAcquiredChannels()).toEqual([]);
      expect(lost).toEqual(["alpha"]);
    });

    it("releaseLock 永不返回：5 秒逾時脫困並 warn", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      mockedPrisma.channelListenerLock.deleteMany.mockImplementationOnce(
        () => new Promise(() => undefined)
      );

      const releasing = coordinator.releaseChannel("alpha");
      await jest.advanceTimersByTimeAsync(5_000);
      await releasing;

      expect(coordinator.getAcquiredChannels()).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        "DistributedCoordinator",
        "Failed to release lock for channel alpha",
        expect.objectContaining({ message: "releaseLock timed out" })
      );
    });

    it("releaseAllChannels 永不返回：5 秒逾時脫困", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      coordinator.acquiredChannels.add("alpha");
      mockedPrisma.channelListenerLock.deleteMany.mockImplementationOnce(
        () => new Promise(() => undefined)
      );

      const releasing = coordinator.releaseAllChannels();
      await jest.advanceTimersByTimeAsync(5_000);
      await releasing;

      expect(logger.error).toHaveBeenCalledWith(
        "DistributedCoordinator",
        "Failed to release all channels",
        expect.objectContaining({ message: "releaseAllChannels timed out" })
      );
    });

    it("cleanup 永不返回：5 秒逾時脫困且不打第二支刪除", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;
      mockedPrisma.channelListenerLock.deleteMany.mockImplementationOnce(
        () => new Promise(() => undefined)
      );

      const cleaning = coordinator.cleanupExpiredLocks();
      await jest.advanceTimersByTimeAsync(5_000);
      await cleaning;

      expect(mockedPrisma.listenerInstance.deleteMany).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "DistributedCoordinator",
        "Cleanup of expired locks failed",
        expect.objectContaining({ message: "cleanupExpiredLocks timed out" })
      );
    });
  });

  // ZE：啟動期 DB 操作永不返回時 30 秒逾時走既有失敗路徑，
  // 不擋 CLM 退避重試與 unified initialize。
  describe("startup DB timeouts (ZE)", () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("ensureTablesExist 永不返回：start 30 秒後 reject", async () => {
      const coordinator = new DistributedListenerCoordinator();
      mockedPrisma.$queryRaw.mockImplementationOnce(() => new Promise(() => undefined));
      const starting = coordinator.start();
      const assertion = expect(starting).rejects.toThrow("ensureTablesExist timed out");
      await jest.advanceTimersByTimeAsync(30_000);
      await assertion;
      expect(mockedPrisma.listenerInstance.upsert).not.toHaveBeenCalled();
    });

    it("registerInstance 永不返回：30 秒後照常啟動心跳", async () => {
      const coordinator = new DistributedListenerCoordinator();
      mockedPrisma.listenerInstance.upsert.mockImplementationOnce(
        () => new Promise(() => undefined)
      );
      const starting = coordinator.start();
      await jest.advanceTimersByTimeAsync(30_000);
      await starting;
      expect(logger.error).toHaveBeenCalledWith(
        "DistributedCoordinator",
        "Failed to register instance",
        expect.objectContaining({ message: "registerInstance timed out" })
      );
      await coordinator.stop();
    });

    it("acquireLock 永不返回：30 秒後回 false", async () => {
      const coordinator = new DistributedListenerCoordinator() as unknown as {
        isStarted: boolean;
        tryAcquireChannel: (channelId: string) => Promise<boolean>;
      };
      coordinator.isStarted = true;
      mockedPrisma.$queryRaw.mockImplementationOnce(() => new Promise(() => undefined));
      const acquiring = coordinator.tryAcquireChannel("alpha");
      await jest.advanceTimersByTimeAsync(30_000);
      await expect(acquiring).resolves.toBe(false);
    });
  });
});
