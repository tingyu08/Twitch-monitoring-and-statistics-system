import { twurpleEventSubService } from "../twurple-eventsub.service";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { cacheManager } from "../../utils/cache-manager";

jest.mock("../../db/prisma", () => ({
  prisma: {
    $executeRaw: jest.fn(),
    streamer: { findFirst: jest.fn() },
    channel: { findMany: jest.fn() },
    cheerEvent: { create: jest.fn() },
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

// 直通，不重試：寫入失敗要立即拋出，測試只驗證 flush 本身的加回/丟棄邏輯。
jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: (operation: () => Promise<unknown>) => operation(),
}));

jest.mock("../../utils/dynamic-import", () => ({
  importTwurpleApi: jest.fn(),
  importTwurpleEventSub: jest.fn(),
}));

jest.mock("../twurple-auth.service", () => ({
  twurpleAuthService: {},
}));

jest.mock("../websocket.gateway", () => ({
  webSocketGateway: {},
}));

jest.mock("../../jobs/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((fn: () => Promise<unknown>) => fn()),
}));

jest.mock("../../config/session-write-authority", () => ({
  getSessionWriteAuthority: jest.fn(() => "job"),
}));

jest.mock("../../constants", () => ({
  WriteGuardKeys: {},
  CacheTags: { REVENUE_BITS_AGG: "revenue:bits-agg" },
}));

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: {
    invalidateTag: jest.fn().mockResolvedValue(1),
  },
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const service = twurpleEventSubService as any;
const log = logger as unknown as {
  warn: jest.Mock;
  error: jest.Mock;
};
const raw = prisma as unknown as { $executeRaw: jest.Mock };
const cache = cacheManager as unknown as { invalidateTag: jest.Mock };

function seedCheer(
  streamerId = "streamer-1",
  date = "2026-02-26",
  totalBits = 100,
  eventCount = 1
): void {
  service.cheerDailyAggBuffer.set(`${streamerId}:${date}`, {
    streamerId,
    date,
    totalBits,
    eventCount,
    failedBits: 0,
    failedEvents: 0,
    failedAttempts: 0,
  });
}

describe("TwurpleEventSubService flushCheerDailyAggBuffer (#15)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.cheerDailyAggBuffer.clear();
    service.cheerDailyAggFlushing = false;
    service.cheerDailyAggReady = false;
    service.cheerDailyAggInitPromise = null;
    if (service.cheerDailyAggFlushTimer) {
      clearTimeout(service.cheerDailyAggFlushTimer);
      service.cheerDailyAggFlushTimer = null;
    }
  });

  afterEach(() => {
    if (service.cheerDailyAggFlushTimer) {
      clearTimeout(service.cheerDailyAggFlushTimer);
      service.cheerDailyAggFlushTimer = null;
    }
  });

  it("writes the batch and clears the buffer on success", async () => {
    seedCheer();
    raw.$executeRaw.mockResolvedValue(1);

    await service.flushCheerDailyAggBuffer();

    expect(raw.$executeRaw).toHaveBeenCalledTimes(1);
    expect(service.cheerDailyAggBuffer.size).toBe(0);
  });

  it("does not add back items when ensureCheerDailyAggTable fails", async () => {
    // init 在取走之前就失敗：什麼都沒取走，所以 catch 不該加回任何東西。
    seedCheer();
    service.cheerDailyAggInitPromise = Promise.reject(new Error("init down"));

    await service.flushCheerDailyAggBuffer();

    expect(raw.$executeRaw).not.toHaveBeenCalled();
    // 原本的項目還在 buffer 裡（只出現一次，不是被加回兩次）
    expect(service.cheerDailyAggBuffer.size).toBe(1);
    const item = service.cheerDailyAggBuffer.get("streamer-1:2026-02-26");
    expect(item).toEqual(
      expect.objectContaining({ totalBits: 100, eventCount: 1, failedAttempts: 0 })
    );
    expect(log.error).not.toHaveBeenCalled();
  });

  it("merges cheers arriving during a failed flush into the retried item", async () => {
    seedCheer();
    raw.$executeRaw.mockImplementation(async () => {
      // 寫入期間進來的新 cheer：buffer 裡是新的項目，失敗後要和取走的合併
      await service.incrementCheerDailyAgg("streamer-1", "2026-02-26T12:00:00.000Z", 50);
      throw new Error("insert failed");
    });

    await service.flushCheerDailyAggBuffer();

    expect(service.cheerDailyAggBuffer.size).toBe(1);
    const item = service.cheerDailyAggBuffer.get("streamer-1:2026-02-26");
    // 第 2 輪審查 M4：寫入期間進來的新 cheer 只加在 live（50 bits / 1 件），
    // 取走的舊項目（100 bits / 1 件）搬進 failed；新 cheer 不繼承 failedAttempts。
    expect(item).toEqual(
      expect.objectContaining({
        totalBits: 50,
        eventCount: 1,
        failedBits: 100,
        failedEvents: 1,
        failedAttempts: 1,
      })
    );
  });

  it("writes live + failed totals together on the next flush (M4)", async () => {
    seedCheer();
    raw.$executeRaw.mockRejectedValueOnce(new Error("insert failed"));
    await service.flushCheerDailyAggBuffer();
    // 失敗後 buffer 只剩 failed 部分（100 bits）；再進一筆新 cheer（50 bits）
    await service.incrementCheerDailyAgg("streamer-1", "2026-02-26T13:00:00.000Z", 50);
    raw.$executeRaw.mockResolvedValue(1);

    await service.flushCheerDailyAggBuffer();

    // 下次 flush 寫入 live + failed 的總和（150 bits / 2 件）
    const lastCall = raw.$executeRaw.mock.calls[raw.$executeRaw.mock.calls.length - 1];
    expect(JSON.stringify(lastCall[0])).toContain("150");
    expect(service.cheerDailyAggBuffer.size).toBe(0);
  });

  it("drops items after the max consecutive failures and logs an error", async () => {
    seedCheer();
    raw.$executeRaw.mockRejectedValue(new Error("insert failed"));

    await service.flushCheerDailyAggBuffer(); // 失敗 1 次：加回
    expect(service.cheerDailyAggBuffer.size).toBe(1);
    await service.flushCheerDailyAggBuffer(); // 失敗 2 次：加回
    expect(service.cheerDailyAggBuffer.size).toBe(1);
    await service.flushCheerDailyAggBuffer(); // 失敗 3 次：丟棄 + error

    expect(service.cheerDailyAggBuffer.size).toBe(0);
    expect(log.error).toHaveBeenCalledWith(
      "TwurpleEventSub",
      expect.stringContaining("連續 3 次寫入失敗"),
      expect.anything()
    );
    expect(log.error).toHaveBeenCalledWith(
      "TwurpleEventSub",
      expect.stringContaining("streamer=streamer-1"),
      expect.anything()
    );
    // 第 2 輪審查 M4：丟棄時失效 REVENUE_BITS_AGG，讓下次檢視從 cheer_events 重建。
    expect(cache.invalidateTag).toHaveBeenCalledWith("revenue:bits-agg");
  });

  it("drops only the failed portion and keeps live cheers (M4)", async () => {
    seedCheer();
    raw.$executeRaw.mockRejectedValue(new Error("insert failed"));
    await service.flushCheerDailyAggBuffer(); // 失敗 1 次：failed=100
    await service.flushCheerDailyAggBuffer(); // 失敗 2 次：failed=100
    // 第 3 次 flush 期間進來的新 cheer（live 50 bits）不受丟棄影響
    raw.$executeRaw.mockImplementation(async () => {
      await service.incrementCheerDailyAgg("streamer-1", "2026-02-26T14:00:00.000Z", 50);
      throw new Error("insert failed");
    });
    await service.flushCheerDailyAggBuffer(); // 失敗 3 次：只丟 failed 部分

    expect(service.cheerDailyAggBuffer.size).toBe(1);
    const item = service.cheerDailyAggBuffer.get("streamer-1:2026-02-26");
    expect(item).toEqual(
      expect.objectContaining({
        totalBits: 50,
        eventCount: 1,
        failedBits: 0,
        failedEvents: 0,
        failedAttempts: 0,
      })
    );
    expect(cache.invalidateTag).toHaveBeenCalledTimes(1);
  });

  it("invalidates the tag only once when several keys are dropped in one flush (M4)", async () => {
    seedCheer("streamer-1", "2026-02-26", 100, 1);
    seedCheer("streamer-2", "2026-02-26", 200, 2);
    raw.$executeRaw.mockRejectedValue(new Error("insert failed"));

    await service.flushCheerDailyAggBuffer();
    await service.flushCheerDailyAggBuffer();
    await service.flushCheerDailyAggBuffer();

    expect(service.cheerDailyAggBuffer.size).toBe(0);
    expect(cache.invalidateTag).toHaveBeenCalledTimes(1);
    expect(cache.invalidateTag).toHaveBeenCalledWith("revenue:bits-agg");
  });

  it("does not throw when invalidateTag fails (M4)", async () => {
    seedCheer();
    raw.$executeRaw.mockRejectedValue(new Error("insert failed"));
    cache.invalidateTag.mockRejectedValueOnce(new Error("redis down"));

    await service.flushCheerDailyAggBuffer();
    await service.flushCheerDailyAggBuffer();
    await expect(service.flushCheerDailyAggBuffer()).resolves.toBeUndefined();

    expect(service.cheerDailyAggBuffer.size).toBe(0);
  });
});

// 第 6 輪審查 CU：cheer 成功記錄不得以 info 帶出觀眾名稱與頻道
describe("TwurpleEventSubService handleChannelCheer logging (CU)", () => {
  const db = prisma as unknown as {
    streamer: { findFirst: jest.Mock };
    cheerEvent: { create: jest.Mock };
  };
  const logMock = logger as unknown as Record<"info" | "warn" | "error" | "debug", jest.Mock>;

  beforeEach(() => {
    jest.clearAllMocks();
    db.streamer.findFirst.mockResolvedValue({ id: "streamer-1" });
    db.cheerEvent.create.mockResolvedValue({ id: "cheer-1" });
    jest.spyOn(service, "incrementCheerDailyAgg").mockResolvedValue(undefined);
  });

  afterEach(() => {
    (service.incrementCheerDailyAgg as jest.Mock).mockRestore();
  });

  it("logs only bits at debug, without viewer or channel names", async () => {
    await service.handleChannelCheer({
      broadcasterId: "b-1",
      broadcasterDisplayName: "SomeStreamer",
      userId: "u-1",
      userDisplayName: "SecretViewer",
      bits: 300,
      isAnonymous: false,
    });

    expect(db.cheerEvent.create).toHaveBeenCalled();
    expect(logMock.debug).toHaveBeenCalledWith("TwurpleEventSub", "Saved cheer event: 300 bits");
    const allArgs = [
      ...logMock.info.mock.calls,
      ...logMock.warn.mock.calls,
      ...logMock.error.mock.calls,
      ...logMock.debug.mock.calls,
    ].flat();
    expect(allArgs.some((arg) => /SecretViewer|SomeStreamer/.test(String(arg)))).toBe(false);
  });
});

// 第 6 輪審查 CW：撤銷合併成一次 reconcile、reconcile 不重入、重訂前 stop 舊物件
describe("TwurpleEventSubService revoke / reconcile (CW)", () => {
  const db = prisma as unknown as { channel: { findMany: jest.Mock } };
  type Stoppable = { stop: jest.Mock };
  let revokeHandler: (subscription: unknown, status: string) => void;
  let created: Array<{ topic: string; channelId: string; sub: Stoppable }>;

  const makeSubscriber = (topic: string) =>
    jest.fn(async (channelId: string) => {
      const sub = { stop: jest.fn() };
      created.push({ topic, channelId, sub });
      return sub;
    });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    created = [];
    service.middleware = {
      onRevoke: jest.fn((handler) => {
        revokeHandler = handler;
      }),
      onSubscriptionCreateFailure: jest.fn(),
      onStreamOnline: makeSubscriber("stream.online"),
      onStreamOffline: makeSubscriber("stream.offline"),
      onChannelUpdate: makeSubscriber("channel.update"),
      onChannelCheer: makeSubscriber("channel.cheer"),
    };
    service.isInitialized = true;
    service.subscribedChannels.clear();
    service.revokedChannels.clear();
    service.pendingTopicResubscribe.clear();
    service.subscriptionObjects.clear();
    service.reconcilePromise = null;
    service.reconcileRerunRequested = false;
    service.revokeReconcileTimer = null;
    service.registerSubscriptionListeners();
  });

  afterEach(() => {
    if (service.revokeReconcileTimer) clearTimeout(service.revokeReconcileTimer);
    service.revokeReconcileTimer = null;
    service.middleware = null;
    service.isInitialized = false;
    service.subscribedChannels.clear();
    service.subscriptionObjects.clear();
    service.pendingTopicResubscribe.clear();
    jest.useRealTimers();
  });

  it("coalesces many retryable revokes into a single reconcile", async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `b${i}`);
    db.channel.findMany.mockResolvedValue(
      ids.map((id) => ({ twitchChannelId: id, channelName: id }))
    );
    for (const id of ids) {
      service.subscribedChannels.add(id);
      revokeHandler({ id: `stream.online.${id}` }, "notification_failures_exceeded");
    }

    await jest.advanceTimersByTimeAsync(60_000);
    await service.reconcilePromise;

    expect(db.channel.findMany).toHaveBeenCalledTimes(1);
    const online = created.filter((c) => c.topic === "stream.online");
    expect(online).toHaveLength(50);
    expect(new Set(online.map((c) => c.channelId)).size).toBe(50);
    expect(created.every((c) => c.topic === "stream.online")).toBe(true);
    expect(service.revokeReconcileTimer).toBeNull();
  });

  it("does not run reconcile concurrently and reruns once if requested mid-run", async () => {
    let release!: () => void;
    db.channel.findMany.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve([]))),
    );
    db.channel.findMany.mockResolvedValue([]);

    const first = service.reconcileSubscriptions();
    const second = service.reconcileSubscriptions();
    const third = service.reconcileSubscriptions();

    expect(second).toBe(first);
    expect(third).toBe(first);
    await Promise.resolve();
    expect(db.channel.findMany).toHaveBeenCalledTimes(1);

    release();
    await first;

    // 執行中收到的多次要求合併為一次補跑
    expect(db.channel.findMany).toHaveBeenCalledTimes(2);
    expect(service.reconcilePromise).toBeNull();
  });

  it("stops and drops the old object of a revoked topic before resubscribing", async () => {
    await service.subscribeToChannel("b1", "b1");
    const oldOnline = created.find((c) => c.topic === "stream.online")!.sub;
    const oldOffline = created.find((c) => c.topic === "stream.offline")!.sub;
    expect(service.subscriptionObjects.get("b1")).toHaveLength(4);

    await service.subscribeToChannel("b1", undefined, new Set(["stream.online"]));

    expect(oldOnline.stop).toHaveBeenCalledTimes(1);
    expect(oldOffline.stop).not.toHaveBeenCalled();
    const entries = service.subscriptionObjects.get("b1") as Array<{
      topic: string;
      subscription: Stoppable;
    }>;
    expect(entries).toHaveLength(4);
    expect(entries.filter((e) => e.topic === "stream.online")).toHaveLength(1);
    expect(entries.some((e) => e.subscription === oldOnline)).toBe(false);
  });

  it("treats a channel.update.v2 revoke as the channel.update object", async () => {
    await service.subscribeToChannel("b1", "b1");
    const oldUpdate = created.find((c) => c.topic === "channel.update")!.sub;

    await service.subscribeToChannel("b1", undefined, new Set(["channel.update.v2"]));

    expect(oldUpdate.stop).toHaveBeenCalledTimes(1);
    expect(service.subscriptionObjects.get("b1")).toHaveLength(4);
  });
});
