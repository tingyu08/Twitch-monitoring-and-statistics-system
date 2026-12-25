jest.mock("../twitch-chat.service", () => ({
  twurpleChatService: {
    joinChannel: jest.fn(),
    leaveChannel: jest.fn(),
    ensureOwnChannelJoined: jest.fn().mockResolvedValue(undefined),
    getStatus: jest.fn(),
  },
}));

jest.mock("../distributed-coordinator", () => ({
  distributedCoordinator: {
    start: jest.fn(),
    stop: jest.fn(),
    setOnLockLost: jest.fn(),
    tryAcquireChannel: jest.fn().mockResolvedValue(true),
    releaseChannel: jest.fn(),
    isHeld: jest.fn().mockReturnValue(false),
    getAcquiredChannels: jest.fn().mockReturnValue([]),
    releaseAllChannels: jest.fn().mockResolvedValue(undefined),
    getInstanceId: jest.fn().mockReturnValue("inst-1"),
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

import { distributedCoordinator } from "../distributed-coordinator";
import { twurpleChatService } from "../twitch-chat.service";
import { logger } from "../../utils/logger";
import { ChatListenerManager } from "../chat-listener-manager";

describe("ChatListenerManager", () => {
  let manager: ChatListenerManager;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    (twurpleChatService.getStatus as jest.Mock).mockReturnValue({ connected: true, channels: [] });
    (twurpleChatService.joinChannel as jest.Mock).mockResolvedValue(true);
    (twurpleChatService.leaveChannel as jest.Mock).mockResolvedValue(undefined);
    manager = new ChatListenerManager();
  });

  afterEach(() => {
    manager.stop();
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it("starts and stops health check in standalone mode", async () => {
    await manager.start();

    expect(distributedCoordinator.start).not.toHaveBeenCalled();
    expect((manager as any).healthCheckInterval).not.toBeNull();

    manager.stop();
    expect((manager as any).healthCheckInterval).toBeNull();
  });

  // MC：協調器啟動失敗不擋 CLM 啟動，退避後重試成功
  it("retries coordinator start after failure without blocking start", async () => {
    const previousMode = process.env.ENABLE_DISTRIBUTED_MODE;
    try {
      process.env.ENABLE_DISTRIBUTED_MODE = "true";
      jest.resetModules();
      let freshManager: InstanceType<typeof ChatListenerManager> | undefined;
      let freshCoordinator: typeof distributedCoordinator | undefined;
      jest.isolateModules(() => {
        const freshModule =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require("../chat-listener-manager") as typeof import("../chat-listener-manager");
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        freshCoordinator = require("../distributed-coordinator").distributedCoordinator;
        freshManager = new freshModule.ChatListenerManager();
      });
      (freshCoordinator!.start as jest.Mock)
        .mockRejectedValueOnce(new Error("db down"))
        .mockResolvedValue(undefined);

      await expect(freshManager!.start()).resolves.toBeUndefined();
      expect((freshManager as any).healthCheckInterval).not.toBeNull();

      await jest.advanceTimersByTimeAsync(30_000);
      expect(freshCoordinator!.start).toHaveBeenCalledTimes(2);
      freshManager!.stop();
    } finally {
      if (previousMode === undefined) delete process.env.ENABLE_DISTRIBUTED_MODE;
      else process.env.ENABLE_DISTRIBUTED_MODE = previousMode;
    }
  });

  it("starts distributed coordinator when distributed mode is enabled", async () => {
    const previousMode = process.env.ENABLE_DISTRIBUTED_MODE;
    try {
      process.env.ENABLE_DISTRIBUTED_MODE = "true";
      jest.resetModules();

      let ChatListenerManagerCtor: typeof ChatListenerManager | undefined;
      let freshCoordinatorModule: typeof import("../distributed-coordinator") | undefined;

      jest.isolateModules(() => {
        const freshModule =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require("../chat-listener-manager") as typeof import("../chat-listener-manager");
        freshCoordinatorModule =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require("../distributed-coordinator") as typeof import("../distributed-coordinator");
        ChatListenerManagerCtor = freshModule.ChatListenerManager;
      });

      expect(ChatListenerManagerCtor).toBeDefined();
      expect(freshCoordinatorModule).toBeDefined();

      const freshManager = new ChatListenerManagerCtor!();

      await freshManager.start();

      expect(freshCoordinatorModule!.distributedCoordinator.start).toHaveBeenCalledTimes(1);
      freshManager.stop();
    } finally {
      if (previousMode === undefined) {
        delete process.env.ENABLE_DISTRIBUTED_MODE;
      } else {
        process.env.ENABLE_DISTRIBUTED_MODE = previousMode;
      }

      jest.resetModules();
    }
  });

  it("requestListen updates existing channel info", async () => {
    (twurpleChatService.getStatus as jest.Mock).mockReturnValue({
      connected: true,
      channels: ["demo"],
    });
    await manager.requestListen("demo", { priority: 1, isLive: true });
    const ok = await manager.requestListen("#Demo", { priority: 5, isLive: false });

    expect(ok).toBe(true);
    expect(twurpleChatService.joinChannel).toHaveBeenCalledTimes(1);
    const channels = manager.getChannels();
    expect(channels).toHaveLength(1);
    expect(channels[0].priority).toBe(5);
    expect(channels[0].isLive).toBe(false);
  });

  it("requestListen keeps existing values when update options are omitted", async () => {
    (twurpleChatService.getStatus as jest.Mock).mockReturnValue({
      connected: true,
      channels: ["demo"],
    });
    await manager.requestListen("demo", { priority: 3, isLive: true });

    const ok = await manager.requestListen("demo");

    expect(ok).toBe(true);
    expect(twurpleChatService.joinChannel).toHaveBeenCalledTimes(1);
    const [info] = manager.getChannels();
    expect(info.priority).toBe(3);
    expect(info.isLive).toBe(true);
  });

  it("requestListen tolerates inconsistent has/get state", async () => {
    (manager as any).channels = {
      has: jest.fn().mockReturnValue(true),
      get: jest.fn().mockReturnValue(undefined),
      size: 0,
    };

    const ok = await manager.requestListen("demo");

    expect(ok).toBe(true);
    expect(twurpleChatService.joinChannel).not.toHaveBeenCalled();
  });

  it("requestListen returns false when full and eviction fails", async () => {
    for (let i = 0; i < 80; i += 1) {
      (manager as any).channels.set(`c${i}`, {
        channelName: `c${i}`,
        isLive: true,
        lastActivity: new Date(),
        priority: 1,
        viewerCount: 0,
      });
    }

    const ok = await manager.requestListen("overflow");

    expect(ok).toBe(false);
    expect(twurpleChatService.leaveChannel).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      "ListenerManager",
      expect.stringContaining("無法加入頻道 overflow")
    );
  });

  it("requestListen evicts lowest-priority offline channel when full", async () => {
    for (let i = 0; i < 80; i += 1) {
      (manager as any).channels.set(`c${i}`, {
        channelName: `c${i}`,
        isLive: i !== 0,
        lastActivity: new Date(),
        priority: i === 0 ? 0 : 5,
        viewerCount: 0,
      });
    }

    const ok = await manager.requestListen("new-channel", { isLive: true });

    expect(ok).toBe(true);
    expect(twurpleChatService.leaveChannel).toHaveBeenCalledWith("c0");
    expect(twurpleChatService.joinChannel).toHaveBeenCalledWith("new-channel");
  });

  // 第 6 輪審查 KB（JT regression）：只剩 1 名額時並行兩頻道只有一個 join
  it("concurrent requestListen respects reserved slots (JT)", async () => {
    for (let i = 0; i < 79; i += 1) {
      (manager as any).channels.set(`c${i}`, {
        channelName: `c${i}`,
        isLive: true,
        lastActivity: new Date(),
        priority: 1,
        viewerCount: 0,
      });
    }
    let resolveJoin: (v: boolean) => void = () => undefined;
    (twurpleChatService.joinChannel as jest.Mock).mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveJoin = resolve;
        })
    );

    const first = manager.requestListen("first-new", { isLive: true });
    const second = manager.requestListen("second-new", { isLive: true });
    await Promise.resolve();
    await Promise.resolve();

    expect(twurpleChatService.joinChannel).toHaveBeenCalledTimes(1);
    resolveJoin(true);
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect((manager as any).reservedSlots).toBe(0);
  });

  it("requestListen handles joinChannel failure", async () => {
    (twurpleChatService.joinChannel as jest.Mock).mockResolvedValueOnce(false);

    const ok = await manager.requestListen("demo");

    expect(ok).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith("ListenerManager", "加入頻道未成功：demo");
  });

  it("requestListen re-joins tracked channel when chat service lost subscription", async () => {
    await manager.requestListen("demo", { priority: 1, isLive: true });
    (twurpleChatService.getStatus as jest.Mock).mockReturnValue({ connected: true, channels: [] });

    const ok = await manager.requestListen("demo", { priority: 2 });

    expect(ok).toBe(true);
    expect(twurpleChatService.joinChannel).toHaveBeenCalledTimes(2);
    expect(manager.getChannels()[0].priority).toBe(2);
  });

  it("requestListen returns false when tracked channel re-join fails", async () => {
    await manager.requestListen("demo", { priority: 1, isLive: true });
    (twurpleChatService.getStatus as jest.Mock).mockReturnValue({ connected: true, channels: [] });
    (twurpleChatService.joinChannel as jest.Mock).mockResolvedValueOnce(false);

    const ok = await manager.requestListen("demo");

    expect(ok).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "ListenerManager",
      "頻道 demo 狀態不一致且重新加入失敗"
    );
  });

  it("stopListening removes known channel and ignores unknown channel", async () => {
    await manager.requestListen("demo");
    await manager.stopListening("#demo");
    await manager.stopListening("unknown");

    expect(twurpleChatService.leaveChannel).toHaveBeenCalledTimes(1);
    expect(manager.getChannels()).toHaveLength(0);
  });

  it("updateChannelStatus updates status and decrements offline priority", async () => {
    await manager.requestListen("demo", { priority: 2, isLive: true });

    manager.updateChannelStatus("#demo", false, 123);

    const [info] = manager.getChannels();
    expect(info.isLive).toBe(false);
    expect(info.viewerCount).toBe(123);
    expect(info.priority).toBe(1);
  });

  it("updateChannelStatus ignores unknown channel", () => {
    manager.updateChannelStatus("missing", false, 999);

    expect(manager.getChannels()).toHaveLength(0);
  });

  it("updateChannelStatus does not change priority for live status or zero-priority offline", async () => {
    await manager.requestListen("live-channel", { priority: 2, isLive: false });
    await manager.requestListen("offline-zero", { priority: 0, isLive: false });

    manager.updateChannelStatus("live-channel", true);
    manager.updateChannelStatus("offline-zero", false);

    const channels = manager.getChannels();
    const liveInfo = channels.find((channel) => channel.channelName === "live-channel");
    const zeroInfo = channels.find((channel) => channel.channelName === "offline-zero");

    expect(liveInfo?.priority).toBe(2);
    expect(liveInfo?.viewerCount).toBe(0);
    expect(liveInfo?.isLive).toBe(true);
    expect(zeroInfo?.priority).toBe(0);
    expect(zeroInfo?.isLive).toBe(false);
  });

  it("performHealthCheck removes inactive offline channels", async () => {
    await manager.requestListen("offline-old", { isLive: false });
    await manager.requestListen("live-keep", { isLive: true });

    const old = new Date(Date.now() - 31 * 60 * 1000);
    (manager as any).channels.get("offline-old").lastActivity = old;

    (manager as any).performHealthCheck();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(twurpleChatService.leaveChannel).toHaveBeenCalledWith("offline-old");
    expect(logger.info).toHaveBeenCalledWith(
      "ListenerManager",
      "已自動停止非活躍頻道：offline-old"
    );
    expect(logger.info).toHaveBeenCalledWith("ListenerManager", "健康檢查：已移除 1 個非活躍頻道");
  });

  it("performHealthCheck marks unhealthy when service throws", () => {
    (twurpleChatService.getStatus as jest.Mock).mockImplementationOnce(() => {
      throw new Error("status failed");
    });

    (manager as any).performHealthCheck();

    expect((manager as any).isHealthy).toBe(false);
    expect(logger.error).toHaveBeenCalledWith("ListenerManager", "健康檢查失敗", expect.any(Error));
  });

  it("logs error when async stopListening fails in health check", async () => {
    await manager.requestListen("offline-old", { isLive: false });
    const old = new Date(Date.now() - 31 * 60 * 1000);
    (manager as any).channels.get("offline-old").lastActivity = old;

    (twurpleChatService.leaveChannel as jest.Mock).mockRejectedValueOnce(new Error("stop failed"));

    (manager as any).performHealthCheck();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(logger.error).toHaveBeenCalledWith(
      "ListenerManager",
      "停止頻道失敗：offline-old",
      expect.any(Error)
    );
  });

  // 第 6 輪審查 IB（HW regression）：join 飛行中 stop 排隊，join 完成後必須離開
  it("stop queued during pending join still leaves channel (HW/IB)", async () => {
    let resolveJoin: (v: boolean) => void = () => undefined;
    (twurpleChatService.joinChannel as jest.Mock).mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveJoin = resolve;
        })
    );

    const listenPromise = manager.requestListen("race-chan", { isLive: true });
    const stopPromise = manager.stopListening("race-chan");
    await Promise.resolve();
    await Promise.resolve();
    resolveJoin(true);
    await listenPromise;
    await stopPromise;

    expect(twurpleChatService.leaveChannel).toHaveBeenCalledWith("race-chan");
    expect((manager as any).channels.has("race-chan")).toBe(false);
  });

  // 第 6 輪審查 IB：條件式停止被新的 isLive 擋下
  it("health check does not stop channel that went live while queued (IB)", async () => {
    await manager.requestListen("back-live", { isLive: false });
    const old = new Date(Date.now() - 31 * 60 * 1000);
    const info = (manager as any).channels.get("back-live");
    info.lastActivity = old;

    // 模擬排隊期間開台：健康檢查判定後、序列執行前 isLive 變 true
    const original = (manager as any).stopIfStillInactive.bind(manager);
    (manager as any).stopIfStillInactive = (name: string) => {
      info.isLive = true;
      info.lastActivity = new Date();
      return original(name);
    };

    (manager as any).performHealthCheck();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(twurpleChatService.leaveChannel).not.toHaveBeenCalledWith("back-live");
    expect((manager as any).channels.has("back-live")).toBe(true);
  });

  it("startHealthCheck returns early when interval already exists", () => {
    const setIntervalSpy = jest.spyOn(global, "setInterval");

    (manager as any).startHealthCheck();
    (manager as any).startHealthCheck();

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
  });

  it("health check interval callback invokes performHealthCheck", () => {
    const performHealthCheckSpy = jest
      .spyOn(manager as any, "performHealthCheck")
      .mockImplementation(() => undefined);

    (manager as any).startHealthCheck();
    expect(performHealthCheckSpy).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(5 * 60 * 1000);

    expect(performHealthCheckSpy).toHaveBeenCalledTimes(2);
  });

  it("getStats and getHealthStatus return expected summary", async () => {
    await manager.requestListen("a", { isLive: true });
    await manager.requestListen("b", { isLive: false });

    const stats = manager.getStats();
    expect(stats.totalChannels).toBe(2);
    expect(stats.activeChannels).toBe(1);
    expect(stats.pausedChannels).toBe(1);
    expect(stats.instanceId).toBe("standalone");

    (twurpleChatService.getStatus as jest.Mock).mockReturnValueOnce({ connected: false });
    expect(manager.getHealthStatus().status).toBe("unhealthy");

    (twurpleChatService.getStatus as jest.Mock).mockReturnValueOnce({
      connected: true,
      channels: [],
    });
    for (let i = 0; i < 71; i += 1) {
      (manager as any).channels.set(`d${i}`, {
        channelName: `d${i}`,
        isLive: true,
        lastActivity: new Date(),
        priority: 1,
        viewerCount: 0,
      });
    }
    expect(manager.getHealthStatus().status).toBe("degraded");
  });

  it("returns healthy status when connected and listener count is below threshold", async () => {
    await manager.requestListen("healthy-channel", { isLive: true });
    (twurpleChatService.getStatus as jest.Mock).mockReturnValueOnce({
      connected: true,
      channels: [],
    });

    const health = manager.getHealthStatus();

    expect(health.status).toBe("healthy");
    expect(health.details.connected).toBe(true);
  });

  it("getStats uses distributed instance id when distributed mode is enabled", async () => {
    const previousMode = process.env.ENABLE_DISTRIBUTED_MODE;
    try {
      process.env.ENABLE_DISTRIBUTED_MODE = "true";
      jest.resetModules();

      let ChatListenerManagerCtor: typeof ChatListenerManager | undefined;

      jest.isolateModules(() => {
        const freshModule =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require("../chat-listener-manager") as typeof import("../chat-listener-manager");
        ChatListenerManagerCtor = freshModule.ChatListenerManager;
      });

      expect(ChatListenerManagerCtor).toBeDefined();

      const freshManager = new ChatListenerManagerCtor!();

      const stats = freshManager.getStats();

      expect(stats.instanceId).toBe("inst-1");
    } finally {
      if (previousMode === undefined) {
        delete process.env.ENABLE_DISTRIBUTED_MODE;
      } else {
        process.env.ENABLE_DISTRIBUTED_MODE = previousMode;
      }

      jest.resetModules();
    }
  });

  // XA：分散式模式 rejoin 分支（已在 channels 但未 joined）先補覆蓋再拆分
  describe("distributed rejoin of existing channel", () => {
    function setupDistributedRejoin() {
      const previousMode = process.env.ENABLE_DISTRIBUTED_MODE;
      process.env.ENABLE_DISTRIBUTED_MODE = "true";
      jest.resetModules();

      let freshManager: InstanceType<typeof ChatListenerManager> | undefined;
      let freshCoordinator: typeof distributedCoordinator | undefined;
      let freshChat: typeof twurpleChatService | undefined;
      jest.isolateModules(() => {
        const freshModule =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require("../chat-listener-manager") as typeof import("../chat-listener-manager");
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        freshCoordinator = require("../distributed-coordinator").distributedCoordinator;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        freshChat = require("../twitch-chat.service").twurpleChatService;
        freshManager = new freshModule.ChatListenerManager();
      });

      (freshChat!.getStatus as jest.Mock).mockReturnValue({ connected: true, channels: [] });
      (freshChat!.joinChannel as jest.Mock).mockResolvedValue(true);
      (freshCoordinator!.isHeld as jest.Mock).mockReturnValue(false);
      (freshCoordinator!.tryAcquireChannel as jest.Mock).mockResolvedValue(true);
      (freshCoordinator!.releaseChannel as jest.Mock).mockResolvedValue(undefined);
      (freshManager as any).channels.set("demo", {
        channelName: "demo",
        isLive: false,
        lastActivity: new Date(0),
        priority: 1,
        viewerCount: 0,
      });

      return {
        manager: freshManager!,
        coordinator: freshCoordinator!,
        chat: freshChat!,
        restore: () => {
          freshManager!.stop();
          if (previousMode === undefined) delete process.env.ENABLE_DISTRIBUTED_MODE;
          else process.env.ENABLE_DISTRIBUTED_MODE = previousMode;
          jest.resetModules();
        },
      };
    }

    it("returns false without joining when the lock cannot be acquired", async () => {
      const ctx = setupDistributedRejoin();
      try {
        (ctx.coordinator.tryAcquireChannel as jest.Mock).mockResolvedValue(false);

        await expect(ctx.manager.requestListen("demo")).resolves.toBe(false);

        expect(ctx.chat.joinChannel).not.toHaveBeenCalled();
        expect(ctx.manager.getChannels()).toHaveLength(0);
      } finally {
        ctx.restore();
      }
    });

    it("releases a newly acquired lock and drops the channel when rejoin fails", async () => {
      const ctx = setupDistributedRejoin();
      try {
        (ctx.chat.joinChannel as jest.Mock).mockResolvedValue(false);

        await expect(ctx.manager.requestListen("demo")).resolves.toBe(false);

        expect(ctx.coordinator.releaseChannel).toHaveBeenCalledWith("demo");
        expect(ctx.manager.getChannels()).toHaveLength(0);
      } finally {
        ctx.restore();
      }
    });

    it("keeps a previously held lock and the channel when rejoin fails", async () => {
      const ctx = setupDistributedRejoin();
      try {
        (ctx.coordinator.isHeld as jest.Mock).mockReturnValue(true);
        (ctx.chat.joinChannel as jest.Mock).mockResolvedValue(false);

        await expect(ctx.manager.requestListen("demo")).resolves.toBe(false);

        expect(ctx.coordinator.releaseChannel).not.toHaveBeenCalled();
        expect(ctx.manager.getChannels()).toHaveLength(1);
      } finally {
        ctx.restore();
      }
    });

    // ZN：rejoin 期間鎖被 releaseAll 放掉，join 後複查取不到就離開刪 map
    it("leaves and drops channel when lock lost during rejoin (ZN)", async () => {
      const ctx = setupDistributedRejoin();
      try {
        (ctx.coordinator.tryAcquireChannel as jest.Mock)
          .mockResolvedValueOnce(true)
          .mockResolvedValueOnce(false);

        await expect(ctx.manager.requestListen("demo")).resolves.toBe(false);

        expect(ctx.chat.leaveChannel).toHaveBeenCalledWith("demo");
        expect(ctx.manager.getChannels()).toHaveLength(0);
      } finally {
        ctx.restore();
      }
    });

    it("updates channel info and returns true when rejoin succeeds", async () => {
      const ctx = setupDistributedRejoin();
      try {
        await expect(
          ctx.manager.requestListen("demo", { priority: 5, isLive: true })
        ).resolves.toBe(true);

        expect(ctx.chat.joinChannel).toHaveBeenCalledWith("demo");
        const [info] = ctx.manager.getChannels();
        expect(info.priority).toBe(5);
        expect(info.isLive).toBe(true);
        expect(info.lastActivity.getTime()).toBeGreaterThan(0);
      } finally {
        ctx.restore();
      }
    });
  });
  // ZN：新頻道 join 期間鎖被 releaseAll 放掉，join 後複查取不到就離開
  describe("distributed requestListen post-join lock recheck (ZN)", () => {
    it("leaves without tracking when lock lost during join", async () => {
      const previousMode = process.env.ENABLE_DISTRIBUTED_MODE;
      process.env.ENABLE_DISTRIBUTED_MODE = "true";
      jest.resetModules();
      let freshManager: InstanceType<typeof ChatListenerManager> | undefined;
      let freshCoordinator: typeof distributedCoordinator | undefined;
      let freshChat: typeof twurpleChatService | undefined;
      try {
        jest.isolateModules(() => {
          const freshModule =
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            require("../chat-listener-manager") as typeof import("../chat-listener-manager");
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          freshCoordinator = require("../distributed-coordinator").distributedCoordinator;
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          freshChat = require("../twitch-chat.service").twurpleChatService;
          freshManager = new freshModule.ChatListenerManager();
        });
        (freshChat!.joinChannel as jest.Mock).mockResolvedValue(true);
        (freshChat!.leaveChannel as jest.Mock).mockResolvedValue(undefined);
        (freshCoordinator!.isHeld as jest.Mock).mockReturnValue(false);
        (freshCoordinator!.tryAcquireChannel as jest.Mock)
          .mockResolvedValueOnce(true)
          .mockResolvedValueOnce(false);
        (freshCoordinator!.getAcquiredChannels as jest.Mock).mockReturnValue([]);

        await expect(freshManager!.requestListen("demo")).resolves.toBe(false);

        expect(freshCoordinator!.tryAcquireChannel).toHaveBeenCalledTimes(2);
        expect(freshChat!.leaveChannel).toHaveBeenCalledWith("demo");
        expect(freshManager!.getChannels()).toHaveLength(0);
      } finally {
        freshManager?.stop();
        if (previousMode === undefined) delete process.env.ENABLE_DISTRIBUTED_MODE;
        else process.env.ENABLE_DISTRIBUTED_MODE = previousMode;
        jest.resetModules();
      }
    });
  });
});
