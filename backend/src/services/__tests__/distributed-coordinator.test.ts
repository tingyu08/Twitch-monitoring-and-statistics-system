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
      expect(mockedPrisma.listenerInstance.delete).not.toHaveBeenCalled();
    });

    it("stop releases all channels and unregisters the instance", async () => {
      const coordinator = new DistributedListenerCoordinator() as any;

      coordinator.isStarted = true;
      coordinator.acquiredChannels.add("alpha");
      coordinator.acquiredChannels.add("beta");
      coordinator.heartbeatInterval = setInterval(() => {}, 1000);

      await coordinator.stop();

      expect(coordinator.getAcquiredChannels()).toEqual([]);
      expect(mockedPrisma.channelListenerLock.deleteMany).toHaveBeenCalledWith({
        where: {
          instanceId: coordinator.getInstanceId(),
          channelId: { in: ["alpha", "beta"] },
        },
      });
      expect(mockedPrisma.listenerInstance.delete).toHaveBeenCalledWith({
        where: { instanceId: coordinator.getInstanceId() },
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

    it("returns empty array when getAllInstances fails", async () => {
      const coordinator = new DistributedListenerCoordinator();
      mockedPrisma.listenerInstance.findMany.mockRejectedValueOnce(new Error("db failed"));

      const result = await coordinator.getAllInstances();

      expect(result).toEqual([]);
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

    it("returns empty array when getChannelLocks fails", async () => {
      const coordinator = new DistributedListenerCoordinator();
      mockedPrisma.channelListenerLock.findMany.mockRejectedValueOnce(new Error("db failed"));

      const result = await coordinator.getChannelLocks();

      expect(result).toEqual([]);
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
        where: { channelId: "alpha", instanceId: coordinator.getInstanceId() },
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
