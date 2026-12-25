import express from "express";
import request from "supertest";
import { twurpleEventSubService } from "../twurple-eventsub.service";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { lockFollowOwnerEligible } from "../../utils/viewer-eligibility";

jest.mock("../../db/prisma", () => {
  const mockPrisma = {
    $executeRaw: jest.fn(),
    // UX：cheer 暫停收集檢查（預設查無 viewer 列 = 未暫停）
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn(),
    streamer: { findFirst: jest.fn() },
    channel: { findMany: jest.fn() },
    cheerEvent: { create: jest.fn() },
  };
  mockPrisma.$transaction.mockImplementation((fn: (tx: typeof mockPrisma) => unknown) =>
    fn(mockPrisma)
  );
  return { prisma: mockPrisma };
});

// 第 6 輪審查 LL：cheer 寫入前鎖 streamer 資格
jest.mock("../../utils/viewer-eligibility", () => ({
  lockFollowOwnerEligible: jest.fn(),
}));

jest.mock("../../utils/logger", () => ({
  twurpleLoggerOptions: () => ({ minLevel: "error" }),
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// 第 6 輪審查 FV：mock 帶真重試語意（可重試錯誤重跑 operation），
// 否則 cheer create 改回包重試也測不出來（FS regression 防護）
jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: async (operation: () => Promise<unknown>) => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof Error && /timeout|econnreset/i.test(error.message)) {
        return operation();
      }
      throw error;
    }
  },
}));

jest.mock("../../utils/esm-import", () => ({
  importTwurpleApi: jest.fn(),
  importTwurpleEventSub: jest.fn(),
}));

jest.mock("../twurple-auth.service", () => ({
  twurpleAuthService: {},
}));

jest.mock("../websocket.gateway", () => ({
  webSocketGateway: {},
}));

jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((fn: () => Promise<unknown>) => fn()),
}));

jest.mock("../../config/session-write-authority", () => ({
  getSessionWriteAuthority: jest.fn(() => "job"),
}));

jest.mock("../../constants", () => ({
  WriteGuardKeys: {},
  CacheTags: { VIEWER_CHANNELS: "viewer:channels" },
}));

// 第 6 輪審查 FF：service 現在會清追蹤列表快取，mock 掉避免載入真 cacheManager
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: {
    invalidateTag: jest.fn().mockResolvedValue(1),
  },
}));

const service = twurpleEventSubService as any;

// 第 6 輪審查 CU：cheer 成功記錄不得以 info 帶出觀眾名稱與頻道
describe("TwurpleEventSubService handleChannelCheer logging (CU)", () => {
  const db = prisma as unknown as {
    streamer: { findFirst: jest.Mock };
    cheerEvent: { create: jest.Mock };
    $transaction: jest.Mock;
  };
  const logMock = logger as unknown as Record<"info" | "warn" | "error" | "debug", jest.Mock>;

  beforeEach(() => {
    jest.clearAllMocks();
    db.streamer.findFirst.mockResolvedValue({ id: "streamer-1" });
    db.cheerEvent.create.mockResolvedValue({ id: "cheer-1" });
    (lockFollowOwnerEligible as jest.Mock).mockResolvedValue(true);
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

  // 第 6 輪審查 LL：streamer 已刪帳匿名化時不寫入 cheer
  it("does not save cheer when streamer anonymized (LL)", async () => {
    (lockFollowOwnerEligible as jest.Mock).mockResolvedValue(false);

    await service.handleChannelCheer({
      broadcasterId: "b-1",
      broadcasterDisplayName: "SomeStreamer",
      userId: "u-1",
      userDisplayName: "SecretViewer",
      bits: 100,
      isAnonymous: false,
    });

    expect(db.cheerEvent.create).not.toHaveBeenCalled();
  });

  // 第 6 輪審查 UX：暫停收集的觀眾 cheer 改存匿名（bits 照存、營收不受影響），
  // 未暫停維持實名（舊行為）
  it("anonymizes cheer from collection-paused viewer, keeps named otherwise (UX)", async () => {
    const queryRaw = prisma.$queryRaw as jest.Mock;
    queryRaw.mockResolvedValue([{ collectionPaused: true }]);

    await service.handleChannelCheer({
      broadcasterId: "b-1",
      broadcasterDisplayName: "SomeStreamer",
      userId: "u-1",
      userDisplayName: "SecretViewer",
      bits: 100,
      isAnonymous: false,
    });

    expect(db.cheerEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        twitchUserId: null,
        userName: null,
        isAnonymous: true,
        bits: 100,
      }),
    });

    db.cheerEvent.create.mockClear();
    queryRaw.mockResolvedValue([{ collectionPaused: false }]);
    await service.handleChannelCheer({
      broadcasterId: "b-1",
      broadcasterDisplayName: "SomeStreamer",
      userId: "u-1",
      userDisplayName: "SecretViewer",
      bits: 100,
      isAnonymous: false,
    });
    expect(db.cheerEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        twitchUserId: "u-1",
        userName: "SecretViewer",
        isAnonymous: false,
        bits: 100,
      }),
    });
  });

  // 第 6 輪審查 DF：cheer_daily_agg 只由 revenue 從 cheer_events 重算（單一寫入者），
  // EventSub 只寫 cheer_events，不得再增量累加聚合表（避免與重算覆寫競態重複計數）。
  it("writes only cheer_events and never increments cheer_daily_agg", async () => {
    jest.useFakeTimers();
    try {
      await service.handleChannelCheer({
        broadcasterId: "b-1",
        broadcasterDisplayName: "SomeStreamer",
        userId: "u-1",
        userDisplayName: "SecretViewer",
        bits: 100,
        isAnonymous: false,
      });
      jest.runOnlyPendingTimers();
      await Promise.resolve();

      expect(db.cheerEvent.create).toHaveBeenCalledTimes(1);
      expect(prisma.$executeRaw as jest.Mock).not.toHaveBeenCalled();
      expect(service.incrementCheerDailyAgg).toBeUndefined();
      // 第 6 輪審查 FV/FS：create 失敗不重試（無冪等鍵，重試會重複計 bits）
      db.cheerEvent.create.mockClear();
      db.cheerEvent.create.mockRejectedValue(new Error("timeout"));
      await service.handleChannelCheer({
        broadcasterId: "b-1",
        broadcasterDisplayName: "SomeStreamer",
        userId: "u-1",
        userDisplayName: "SecretViewer",
        bits: 100,
        isAnonymous: false,
      });
      expect(db.cheerEvent.create).toHaveBeenCalledTimes(1);
      expect(service.flushCheerDailyAggBuffer).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  // VB：交易開始前的暫時性 DB 錯誤（streamer 查詢失敗）退避重試，cheer 不遺失
  it("retries cheer when streamer lookup hits a transient DB error (VB)", async () => {
    jest.useFakeTimers();
    try {
      const transient = Object.assign(new Error("can't reach database server"), { code: "P1001" });
      db.streamer.findFirst.mockRejectedValueOnce(transient);
      const promise = service.handleChannelCheer({
        broadcasterId: "b-1",
        broadcasterDisplayName: "SomeStreamer",
        userId: "u-1",
        userDisplayName: "SecretViewer",
        bits: 100,
        isAnonymous: false,
      });
      await jest.advanceTimersByTimeAsync(1000);
      await promise;
      expect(db.cheerEvent.create).toHaveBeenCalledTimes(1);
      expect(service.cheerRetryInFlight).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  // VB：已進入交易 callback 後的暫時性錯誤不重試（FS，COMMIT 結果不明）
  it("does not retry cheer after entering the transaction (VB/FS)", async () => {
    const transient = Object.assign(new Error("can't reach database server"), { code: "P1001" });
    db.cheerEvent.create.mockRejectedValue(transient);
    await service.handleChannelCheer({
      broadcasterId: "b-1",
      broadcasterDisplayName: "SomeStreamer",
      userId: "u-1",
      userDisplayName: "SecretViewer",
      bits: 100,
      isAnonymous: false,
    });
    expect(db.cheerEvent.create).toHaveBeenCalledTimes(1);
  });

  // VE：$transaction 在 callback 進入前失敗（取連線逾時）原本 mock 一律
  // 直接執行 callback 從未發生；SE 內層重試後應只寫入一次。
  it("retries cheer when $transaction fails before entering callback (VE)", async () => {
    jest.useFakeTimers();
    try {
      db.$transaction.mockRejectedValueOnce(new Error("timeout exceeded when trying to connect"));
      const promise = service.handleChannelCheer({
        broadcasterId: "b-1",
        broadcasterDisplayName: "SomeStreamer",
        userId: "u-1",
        userDisplayName: "SecretViewer",
        bits: 100,
        isAnonymous: false,
      });
      await jest.advanceTimersByTimeAsync(500);
      await promise;
      expect(db.cheerEvent.create).toHaveBeenCalledTimes(1);
      expect(service.cheerRetryInFlight).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  // VE：交易前持續暫時性失敗，退避耗盡後放棄、記 error、計數歸零
  it("gives up cheer after pre-transaction retries are exhausted (VE)", async () => {
    jest.useFakeTimers();
    try {
      db.$transaction.mockRejectedValue(new Error("timeout exceeded when trying to connect"));
      const promise = service.handleChannelCheer({
        broadcasterId: "b-1",
        broadcasterDisplayName: "SomeStreamer",
        userId: "u-1",
        userDisplayName: "SecretViewer",
        bits: 100,
        isAnonymous: false,
      });
      await jest.advanceTimersByTimeAsync(200000);
      await promise;
      expect(db.cheerEvent.create).not.toHaveBeenCalled();
      expect(logMock.error).toHaveBeenCalledWith(
        "TwurpleEventSub",
        "Error handling channel.cheer",
        expect.any(Error)
      );
      expect(service.cheerRetryInFlight).toBe(0);
    } finally {
      // 還原預設 $transaction 實作，避免 mockRejectedValue 漏到其他測試
      db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(prisma));
      jest.useRealTimers();
    }
  });
});

// 第 6 輪審查 CW：撤銷合併成一次 reconcile、reconcile 不重入、重訂前 stop 舊物件
describe("TwurpleEventSubService revoke / reconcile (CW)", () => {
  const db = prisma as unknown as { channel: { findMany: jest.Mock } };
  type Stoppable = { stop: jest.Mock };
  let revokeHandler: (subscription: unknown, status: string) => void;
  let createFailureHandler: (subscription: unknown, error: Error) => void;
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
      onSubscriptionCreateFailure: jest.fn((handler) => {
        createFailureHandler = handler;
      }),
      onStreamOnline: makeSubscriber("stream.online"),
      onStreamOffline: makeSubscriber("stream.offline"),
      onChannelUpdate: makeSubscriber("channel.update"),
      onChannelCheer: makeSubscriber("channel.cheer"),
    };
    service.isInitialized = true;
    service.apiClient = null;
    service.subscribedChannels.clear();
    service.revokedChannels.clear();
    service.pendingTopicResubscribe.clear();
    service.cheerForbiddenAt.clear();
    // YA：建立失敗計數跨測試殘留會污染 cap/24h 重置斷言
    service.createFailureRetries.clear();
    service.pendingUnsubscribeChannels.clear();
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
    service.cheerForbiddenAt.clear();
    service.pendingUnsubscribeChannels.clear();
    jest.useRealTimers();
  });

  // 第 6 輪審查 KA/QK：暫時性失敗與 409 排補訂（計數上限），403 核心 topic 標記撤銷保留 pending
  it("create failure 5xx/409 resubscribe topic, 403 marks revoked (JV/QK)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);
    service.subscribedChannels.add("b1");

    createFailureHandler(
      { id: "channel.cheer.b1" },
      Object.assign(new Error("boom"), { statusCode: 503 })
    );
    await jest.advanceTimersByTimeAsync(60_000);
    await service.reconcilePromise;
    expect(created.filter((c) => c.topic === "channel.cheer")).toHaveLength(1);

    created = [];
    createFailureHandler(
      { id: "channel.cheer.b1" },
      Object.assign(new Error("exists"), { statusCode: 409 })
    );
    await jest.advanceTimersByTimeAsync(60_000);
    // QK：409 排補訂重建 cheer（計數上限內）
    expect(created.filter((c) => c.topic === "channel.cheer")).toHaveLength(1);

    created = [];
    createFailureHandler(
      { id: "stream.online.b1" },
      Object.assign(new Error("forbidden"), { statusCode: 403 })
    );
    await jest.advanceTimersByTimeAsync(60_000);
    // 403 stream.online 標記撤銷，pending 保留未建
    expect(created.filter((c) => c.topic === "stream.online")).toHaveLength(0);
  });

  // QK：撤銷物件留有 _twitchSubscriptionData 也不可被當活訂閱跳過補訂
  it("resubscribes revoked topic even if object kept twitch data (QK)", async () => {
    db.channel.findMany.mockResolvedValue([{ twitchChannelId: "b1", channelName: "b1" }]);
    await service.subscribeToChannel("b1", "b1");
    const online = created.find((c) => c.topic === "stream.online")!.sub as unknown as {
      _twitchSubscriptionData?: unknown;
    };
    online._twitchSubscriptionData = { id: "tw-1" };
    created = [];
    revokeHandler({ id: "stream.online.b1" }, "notification_failures_exceeded");
    await jest.advanceTimersByTimeAsync(60_000);
    await service.reconcilePromise;
    expect(created.filter((c) => c.topic === "stream.online")).toHaveLength(1);
  });

  // UR：漏收撤銷通知時，reconcile 比對遠端訂閱發現 cheer 遺失要補訂，
  // 並清 Twurple 舊快取避免 resume 死訂閱；遠端抓取失敗不可誤判全遺失
  it("resubscribes topic missing remotely and drops stale twurple cache (UR)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);
    await service.subscribeToChannel("b1", "b1");
    for (const entry of service.subscriptionObjects.get("b1")) {
      entry.createdAt = Date.now() - 11 * 60 * 1000;
      entry.subscription._twitchSubscriptionData = { id: "tw-x" };
    }
    const prefix = "https://example.com/api/eventsub/event/";
    service.callbackUrlPrefix = prefix;
    const dropTwitch = jest.fn();
    service.middleware._dropTwitchSubscription = dropTwitch;
    const remoteSub = (id: string) => ({
      id: `remote-${id}`,
      type: id,
      status: "enabled",
      condition: {},
      _transport: { method: "webhook", callback: `${prefix}${id}.b1` },
    });
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest
            .fn()
            .mockResolvedValue([
              remoteSub("stream.online"),
              remoteSub("stream.offline"),
              remoteSub("channel.update.v2"),
            ]),
        })),
        deleteSubscription: jest.fn().mockResolvedValue(undefined),
      },
    };
    created = [];
    try {
      await service.reconcileSubscriptions();
      expect(created.map((c) => c.topic)).toEqual(["channel.cheer"]);
      expect(dropTwitch).toHaveBeenCalledWith("channel.cheer.b1");

      // 遠端抓取失敗：跳過比對，不可把存活訂閱全判遺失重建
      service.apiClient.eventSub.getSubscriptionsPaginated = jest.fn(() => ({
        getAll: jest.fn().mockRejectedValue(new Error("helix 503")),
      }));
      created = [];
      await service.reconcileSubscriptions();
      expect(created).toHaveLength(0);
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // UU：遠端列還在但狀態失效也要先刪壞列再補訂；建立未滿 10 分鐘不可誤判
  it("resubscribes remotely failed topic after deleting it, spares young entries (UU)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);
    await service.subscribeToChannel("b1", "b1");
    for (const entry of service.subscriptionObjects.get("b1")) {
      entry.createdAt = Date.now() - 11 * 60 * 1000;
      entry.subscription._twitchSubscriptionData = { id: "tw-x" };
    }
    const prefix = "https://example.com/api/eventsub/event/";
    service.callbackUrlPrefix = prefix;
    const remoteSub = (id: string, status = "enabled") => ({
      id: `remote-${id}`,
      type: id,
      status,
      condition: {},
      _transport: { method: "webhook", callback: `${prefix}${id}.b1` },
    });
    const deleteSubscription = jest.fn().mockResolvedValue(undefined);
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest
            .fn()
            .mockResolvedValue([
              remoteSub("stream.online"),
              remoteSub("stream.offline"),
              remoteSub("channel.update.v2"),
              remoteSub("channel.cheer", "notification_failures_exceeded"),
            ]),
        })),
        deleteSubscription,
      },
    };
    created = [];
    try {
      await service.reconcileSubscriptions();
      expect(deleteSubscription).toHaveBeenCalledWith("remote-channel.cheer");
      expect(created.map((c) => c.topic)).toEqual(["channel.cheer"]);

      // 建立未滿 10 分鐘：遠端還看不到也不可刪/重建（建立中競態保護）
      for (const entry of service.subscriptionObjects.get("b1")) {
        entry.createdAt = Date.now();
        entry.subscription._twitchSubscriptionData = { id: "tw-y" };
      }
      service.apiClient.eventSub.getSubscriptionsPaginated = jest.fn(() => ({
        getAll: jest.fn().mockResolvedValue([]),
      }));
      deleteSubscription.mockClear();
      created = [];
      await service.reconcileSubscriptions();
      expect(deleteSubscription).not.toHaveBeenCalled();
      expect(created).toHaveLength(0);
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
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
      () => new Promise((resolve) => (release = () => resolve([])))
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
    expect(service.subscriptionObjects.get("b1")).toHaveLength(3); // WL job 模式不訂 channel.update

    await service.subscribeToChannel("b1", undefined, new Set(["stream.online"]));

    expect(oldOnline.stop).toHaveBeenCalledTimes(1);
    expect(oldOffline.stop).not.toHaveBeenCalled();
    const entries = service.subscriptionObjects.get("b1") as Array<{
      topic: string;
      subscription: Stoppable;
    }>;
    expect(entries).toHaveLength(3);
    expect(entries.filter((e) => e.topic === "stream.online")).toHaveLength(1);
    expect(entries.some((e) => e.subscription === oldOnline)).toBe(false);
  });

  // WL（ARC-3）：job 模式不訂 channel.update，連 onlyTopics 明確指定也擋；
  // 過濾後為空不可誤標已訂閱。v2 revoke 對應物件的測試在 eventsub 模式檔。
  it("does not subscribe channel.update in job mode (WL)", async () => {
    await service.subscribeToChannel("b1", "b1");
    expect(created.map((c) => c.topic)).toEqual([
      "stream.online",
      "stream.offline",
      "channel.cheer",
    ]);

    created = [];
    await service.subscribeToChannel("b2", undefined, new Set(["channel.update.v2"]));
    expect(created).toHaveLength(0);
    expect(service.subscribedChannels.has("b2")).toBe(false);
  });

  // WL：job 模式 reconcile 主動刪遠端既有 channel.update 訂閱釋放 quota
  it("deletes remote channel.update subscriptions in job mode (WL)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);
    const prefix = "https://example.com/api/eventsub/event/";
    service.callbackUrlPrefix = prefix;
    const deleteSubscription = jest.fn().mockResolvedValue(undefined);
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest.fn().mockResolvedValue([
            {
              id: "remote-channel.update.v2",
              type: "channel.update",
              status: "enabled",
              condition: {},
              _transport: { method: "webhook", callback: `${prefix}channel.update.v2.b1` },
            },
          ]),
        })),
        deleteSubscription,
      },
    };
    try {
      await service.reconcileSubscriptions();
      expect(deleteSubscription).toHaveBeenCalledWith("remote-channel.update.v2");
      expect(created.map((c) => c.topic)).not.toContain("channel.update");
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // VG：無 bits:read 授權證據的外部頻道只訂核心 topic，不打必定 403 的
  // cheer；有 active bits:read token 的頻道多訂 cheer（WL job 模式不訂 channel.update）
  it("skips cheer for channels without bits:read authorization (VG)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "ext1", channelName: "ext1", streamer: null },
      {
        twitchChannelId: "own1",
        channelName: "own1",
        streamer: { twitchTokens: [{ id: "t1" }] },
      },
    ]);

    await service.reconcileSubscriptions();

    expect(created.filter((c) => c.channelId === "ext1").map((c) => c.topic)).toEqual([
      "stream.online",
      "stream.offline",
    ]);
    expect(created.filter((c) => c.channelId === "own1").map((c) => c.topic)).toContain(
      "channel.cheer"
    );
    // 查詢須帶授權判定：active token 且 scopes 含 bits:read
    expect(db.channel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          streamer: expect.objectContaining({
            select: expect.objectContaining({
              twitchTokens: expect.objectContaining({
                where: { status: "active", scopes: { contains: "bits:read" } },
              }),
            }),
          }),
        }),
      })
    );
  });

  // VG：啟動時未授權、之後登入授權，reconcile 補訂 cheer 不必等重啟；
  // 已補訂後下一輪不重複建立
  it("adds cheer on reconcile after streamer authorizes bits:read (VG)", async () => {
    await service.subscribeToChannel("b1", "b1", undefined, false);
    expect(created.map((c) => c.topic)).not.toContain("channel.cheer");
    created = [];
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);

    await service.reconcileSubscriptions();
    expect(created.map((c) => c.topic)).toEqual(["channel.cheer"]);

    created = [];
    await service.reconcileSubscriptions();
    expect(created).toHaveLength(0);
  });

  // VG：cheer 403 降 debug 不印 ERROR；授權證據消失後 pending 直接丟棄，
  // 不再每小時重打
  it("logs cheer 403 at debug and drops pending without authorization (VG)", async () => {
    const logMock = logger as unknown as Record<"info" | "warn" | "error" | "debug", jest.Mock>;
    service.subscribedChannels.add("b1");
    createFailureHandler(
      { id: "channel.cheer.b1" },
      Object.assign(new Error("forbidden"), { statusCode: 403 })
    );
    expect(logMock.error).not.toHaveBeenCalled();
    expect(logMock.debug).toHaveBeenCalledWith(
      "TwurpleEventSub",
      expect.stringContaining("bits:read")
    );
    expect(service.pendingTopicResubscribe.get("b1")).toEqual(new Set(["channel.cheer"]));

    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: null },
    ]);
    await service.reconcileSubscriptions();

    expect(created).toHaveLength(0);
    expect(service.pendingTopicResubscribe.has("b1")).toBe(false);
    expect(service.cheerForbiddenAt.has("b1")).toBe(false);
  });

  // XF 拆分前補覆蓋：遠端回空陣列（非抓取失敗）且 entry 已逾 10 分鐘，
  // 同頻道多個 topic 遺失要全部補訂，移除 entry 不可把先移除的寫回
  it("resubscribes all topics when remote list is empty (XF)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);
    await service.subscribeToChannel("b1", "b1");
    for (const entry of service.subscriptionObjects.get("b1")) {
      entry.createdAt = Date.now() - 11 * 60 * 1000;
      entry.subscription._twitchSubscriptionData = { id: "tw-x" };
    }
    service.callbackUrlPrefix = "https://example.com/api/eventsub/event/";
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest.fn().mockResolvedValue([]),
        })),
        deleteSubscription: jest.fn().mockResolvedValue(undefined),
      },
    };
    created = [];
    try {
      await service.reconcileSubscriptions();
      expect(created.map((c) => c.topic).sort()).toEqual([
        "channel.cheer",
        "stream.offline",
        "stream.online",
      ]);
      expect(service.subscriptionObjects.get("b1")).toHaveLength(3);
      expect(service.pendingTopicResubscribe.has("b1")).toBe(false);
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // XF：遠端抓取失敗只跳過比對，本輪仍要訂閱新監控頻道
  it("still subscribes new channels when remote fetch fails (XF)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);
    service.callbackUrlPrefix = "https://example.com/api/eventsub/event/";
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest.fn().mockRejectedValue(new Error("helix 503")),
        })),
        deleteSubscription: jest.fn().mockResolvedValue(undefined),
      },
    };
    try {
      await service.reconcileSubscriptions();
      expect(created.map((c) => c.topic).sort()).toEqual([
        "channel.cheer",
        "stream.offline",
        "stream.online",
      ]);
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // XF：核心 topic 建立拋錯，pending 放回全部 effective topic 且不標已訂閱
  it("queues all effective topics when a core subscription throws (XF)", async () => {
    service.middleware.onStreamOffline = jest.fn().mockRejectedValue(new Error("boom"));
    await service.subscribeToChannel("b1", "b1");
    expect(service.subscribedChannels.has("b1")).toBe(false);
    expect(service.pendingTopicResubscribe.get("b1")).toEqual(
      new Set(["stream.online", "stream.offline", "channel.cheer"])
    );
  });

  // XF：cheer 建立拋錯被內層吞掉，仍標已訂閱且不排 pending
  it("marks subscribed when only cheer subscription throws (XF)", async () => {
    service.middleware.onChannelCheer = jest.fn().mockRejectedValue(new Error("no bits:read"));
    await service.subscribeToChannel("b1", "b1");
    expect(service.subscribedChannels.has("b1")).toBe(true);
    expect(service.pendingTopicResubscribe.has("b1")).toBe(false);
  });

  // XF：requested topic 全都還活著（effective 為空）標已訂閱、不重建
  it("marks subscribed without recreating when topics are alive (XF)", async () => {
    await service.subscribeToChannel("b1", "b1");
    for (const entry of service.subscriptionObjects.get("b1")) {
      entry.subscription._twitchSubscriptionData = { id: "tw-x" };
    }
    service.subscribedChannels.delete("b1");
    created = [];
    await service.subscribeToChannel("b1", undefined, new Set(["stream.online"]));
    expect(created).toHaveLength(0);
    expect(service.subscribedChannels.has("b1")).toBe(true);
  });

  // XF：建立失敗快速補訂達上限（>5）不再排 timer，pending 保留低頻重試
  it("stops fast retry scheduling after create failure cap (XF)", () => {
    for (let i = 0; i < 5; i++) {
      createFailureHandler(
        { id: "stream.online.b9" },
        Object.assign(new Error("boom"), { statusCode: 503 })
      );
      expect(service.revokeReconcileTimer).not.toBeNull();
      clearTimeout(service.revokeReconcileTimer);
      service.revokeReconcileTimer = null;
    }
    createFailureHandler(
      { id: "stream.online.b9" },
      Object.assign(new Error("boom"), { statusCode: 503 })
    );
    expect(service.revokeReconcileTimer).toBeNull();
    expect(service.pendingTopicResubscribe.get("b9")).toEqual(new Set(["stream.online"]));
  });

  // XF：未監控頻道的 pending/cheerForbidden 清理，訂閱物件 stop 並移除
  it("cleans pending and unsubscribes unmonitored channels (XF)", async () => {
    db.channel.findMany.mockResolvedValue([]);
    service.pendingTopicResubscribe.set("b1", new Set(["channel.cheer"]));
    service.cheerForbiddenAt.set("b1", Date.now());
    service.subscribedChannels.add("b1");
    const stop = jest.fn();
    service.subscriptionObjects.set("b1", [
      { topic: "stream.online", createdAt: Date.now(), subscription: { stop } },
    ]);
    service.apiClient = {
      eventSub: {
        getSubscriptionsForUserPaginated: jest.fn(() => ({
          getAll: jest.fn().mockResolvedValue([]),
        })),
        deleteSubscription: jest.fn().mockResolvedValue(undefined),
      },
    };
    try {
      await service.reconcileSubscriptions();
      expect(service.pendingTopicResubscribe.has("b1")).toBe(false);
      expect(service.cheerForbiddenAt.has("b1")).toBe(false);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(service.subscriptionObjects.has("b1")).toBe(false);
      expect(service.subscribedChannels.has("b1")).toBe(false);
    } finally {
      service.apiClient = null;
    }
  });

  // YA：遠端查詢逾時（30 秒）視同抓取失敗跳過比對，不可誤判存活
  // entry 全遺失；逾時後本輪仍要訂閱新監控頻道
  it("skips remote comparison after 30s fetch timeout, still subscribes new (YA)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
      { twitchChannelId: "b2", channelName: "b2", streamer: null },
    ]);
    await service.subscribeToChannel("b1", "b1");
    for (const entry of service.subscriptionObjects.get("b1")) {
      entry.createdAt = Date.now() - 11 * 60 * 1000;
      entry.subscription._twitchSubscriptionData = { id: "tw-x" };
    }
    service.callbackUrlPrefix = "https://example.com/api/eventsub/event/";
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest.fn(() => new Promise(() => {})),
        })),
        deleteSubscription: jest.fn().mockResolvedValue(undefined),
      },
    };
    created = [];
    try {
      let done = false;
      const reconcile = service.reconcileSubscriptions().then(() => {
        done = true;
      });
      await jest.advanceTimersByTimeAsync(29_999);
      expect(done).toBe(false);
      expect(created).toHaveLength(0);

      await jest.advanceTimersByTimeAsync(1);
      await reconcile;
      expect(done).toBe(true);
      // b1 存活 entry 不重建、不排 pending；b2 新頻道照常訂閱
      expect(created.map((c) => `${c.channelId}:${c.topic}`)).toEqual([
        "b2:stream.online",
        "b2:stream.offline",
      ]);
      expect(service.subscriptionObjects.get("b1")).toHaveLength(3);
      expect(service.pendingTopicResubscribe.has("b1")).toBe(false);
      expect(service.reconcilePromise).toBeNull();
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // YA：job mode 刪遠端 channel.update 部分失敗不中斷本輪，
  // 成功者照刪、核心 topic 照訂，失敗者下輪 reconcile 重刪
  it("retries failed job-mode channel.update delete next reconcile (YA)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: null },
      { twitchChannelId: "b2", channelName: "b2", streamer: null },
    ]);
    const prefix = "https://example.com/api/eventsub/event/";
    service.callbackUrlPrefix = prefix;
    const updateRow = (channelId: string) => ({
      id: `remote-channel.update.v2.${channelId}`,
      type: "channel.update",
      status: "enabled",
      condition: {},
      _transport: { method: "webhook", callback: `${prefix}channel.update.v2.${channelId}` },
    });
    let remoteRows = [updateRow("b1"), updateRow("b2")];
    let failB1 = true;
    const deleteSubscription = jest.fn(async (id: string) => {
      if (failB1 && id.endsWith(".b1")) {
        throw Object.assign(new Error("helix 503"), { statusCode: 503 });
      }
    });
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest.fn(async () => remoteRows),
        })),
        deleteSubscription,
      },
    };
    try {
      await service.reconcileSubscriptions();
      expect(deleteSubscription).toHaveBeenCalledWith("remote-channel.update.v2.b1");
      expect(deleteSubscription).toHaveBeenCalledWith("remote-channel.update.v2.b2");
      expect(created.map((c) => `${c.channelId}:${c.topic}`).sort()).toEqual([
        "b1:stream.offline",
        "b1:stream.online",
        "b2:stream.offline",
        "b2:stream.online",
      ]);

      // 下輪只剩 b1 的列且刪除成功；已訂閱頻道不重建核心 topic
      remoteRows = [updateRow("b1")];
      failB1 = false;
      created = [];
      await service.reconcileSubscriptions();
      expect(
        deleteSubscription.mock.calls.filter(([id]) => id === "remote-channel.update.v2.b1")
      ).toHaveLength(2);
      expect(created).toHaveLength(0);
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // YA：遠端壞列刪除 404 照常補訂；非 404（503）保留本地 entry
  // 下輪重刪（移除後新 entry 無 twitch data，壞列永不再刪、重建反覆
  // 409），且同頻道其他遺失 topic 本輪照常補訂
  it("keeps local entry when bad remote row delete fails non-404 (YA)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
      { twitchChannelId: "b2", channelName: "b2", streamer: { twitchTokens: [{ id: "t2" }] } },
    ]);
    await service.subscribeToChannel("b1", "b1");
    await service.subscribeToChannel("b2", "b2");
    for (const channelId of ["b1", "b2"]) {
      for (const entry of service.subscriptionObjects.get(channelId)) {
        entry.createdAt = Date.now() - 11 * 60 * 1000;
        entry.subscription._twitchSubscriptionData = { id: "tw-x" };
      }
    }
    const oldB1Online = service.subscriptionObjects
      .get("b1")
      .find((e: { topic: string }) => e.topic === "stream.online").subscription;
    const prefix = "https://example.com/api/eventsub/event/";
    service.callbackUrlPrefix = prefix;
    const dropTwitch = jest.fn();
    service.middleware._dropTwitchSubscription = dropTwitch;
    const remoteSub = (topic: string, channelId: string, status = "enabled") => ({
      id: `remote-${topic}.${channelId}`,
      type: topic,
      status,
      condition: {},
      _transport: { method: "webhook", callback: `${prefix}${topic}.${channelId}` },
    });
    // b1 online 壞列、offline 遺失；b2 cheer 壞列
    let remoteRows = [
      remoteSub("stream.online", "b1", "notification_failures_exceeded"),
      remoteSub("channel.cheer", "b1"),
      remoteSub("stream.online", "b2"),
      remoteSub("stream.offline", "b2"),
      remoteSub("channel.cheer", "b2", "notification_failures_exceeded"),
    ];
    let failB1Online = true;
    const deleteSubscription = jest.fn(async (id: string) => {
      if (id === "remote-stream.online.b1" && failB1Online) {
        throw Object.assign(new Error("helix 503"), { statusCode: 503 });
      }
      if (id === "remote-channel.cheer.b2") {
        throw Object.assign(new Error("gone"), { statusCode: 404 });
      }
    });
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest.fn(async () => remoteRows),
        })),
        deleteSubscription,
      },
    };
    created = [];
    try {
      await service.reconcileSubscriptions();
      // b1 只補 offline（online 保留待重刪），b2 cheer 404 照常補訂
      expect(created.map((c) => `${c.channelId}:${c.topic}`).sort()).toEqual([
        "b1:stream.offline",
        "b2:channel.cheer",
      ]);
      expect(dropTwitch).not.toHaveBeenCalledWith("stream.online.b1");
      expect(dropTwitch).toHaveBeenCalledWith("channel.cheer.b2");
      expect(
        service.subscriptionObjects
          .get("b1")
          .find((e: { topic: string }) => e.topic === "stream.online").subscription
      ).toBe(oldB1Online);
      expect(service.pendingTopicResubscribe.has("b1")).toBe(false);
      // YH：sweep 為唯一刪壞列點，同輪只刪一次（queueMissing 不再刪）
      expect(
        deleteSubscription.mock.calls.filter(([id]) => id === "remote-stream.online.b1")
      ).toHaveLength(1);

      // 下輪刪除成功，同輪排 pending 補訂 online
      remoteRows = [
        remoteSub("stream.online", "b1", "notification_failures_exceeded"),
        remoteSub("stream.offline", "b1"),
        remoteSub("channel.cheer", "b1"),
        remoteSub("stream.online", "b2"),
        remoteSub("stream.offline", "b2"),
        remoteSub("channel.cheer", "b2"),
      ];
      failB1Online = false;
      created = [];
      await service.reconcileSubscriptions();
      expect(created.map((c) => `${c.channelId}:${c.topic}`)).toEqual(["b1:stream.online"]);
      expect(dropTwitch).toHaveBeenCalledWith("stream.online.b1");
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // YA：verification_pending 視存活不重建；外來 callback 前綴
  // （與本服務等長，slice 後仍對得上）的列不算存活、其 channel.update
  // 也不得被 job mode 誤刪
  it("ignores foreign-prefix remote rows, spares verification_pending (YA)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);
    await service.subscribeToChannel("b1", "b1");
    for (const entry of service.subscriptionObjects.get("b1")) {
      entry.createdAt = Date.now() - 11 * 60 * 1000;
      entry.subscription._twitchSubscriptionData = { id: "tw-x" };
    }
    const prefix = "https://example.com/api/eventsub/event/";
    const foreignPrefix = "https://staging.com/api/eventsub/event/";
    expect(foreignPrefix).toHaveLength(prefix.length);
    service.callbackUrlPrefix = prefix;
    const deleteSubscription = jest.fn().mockResolvedValue(undefined);
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest.fn().mockResolvedValue([
            {
              id: "remote-stream.online.b1",
              type: "stream.online",
              status: "webhook_callback_verification_pending",
              condition: {},
              _transport: { method: "webhook", callback: `${prefix}stream.online.b1` },
            },
            {
              id: "foreign-stream.offline.b1",
              type: "stream.offline",
              status: "enabled",
              condition: {},
              _transport: { method: "webhook", callback: `${foreignPrefix}stream.offline.b1` },
            },
            {
              id: "foreign-channel.update.v2.b1",
              type: "channel.update",
              status: "enabled",
              condition: {},
              _transport: {
                method: "webhook",
                callback: `${foreignPrefix}channel.update.v2.b1`,
              },
            },
          ]),
        })),
        deleteSubscription,
      },
    };
    created = [];
    try {
      await service.reconcileSubscriptions();
      // online 待驗證不重建；offline 外來列不算存活、cheer 遺失，兩者補訂
      expect(created.map((c) => c.topic).sort()).toEqual(["channel.cheer", "stream.offline"]);
      expect(deleteSubscription).not.toHaveBeenCalled();
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // YA：核心 topic 403 標記撤銷期間 pending 保留不丟，1 小時過期後補訂
  it("keeps core 403 pending until revoked mark expires (YA)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: null },
    ]);
    service.subscribedChannels.add("b1");
    createFailureHandler(
      { id: "stream.online.b1" },
      Object.assign(new Error("forbidden"), { statusCode: 403 })
    );
    expect(service.pendingTopicResubscribe.get("b1")).toEqual(new Set(["stream.online"]));

    await service.reconcileSubscriptions();
    expect(created).toHaveLength(0);
    expect(service.pendingTopicResubscribe.get("b1")).toEqual(new Set(["stream.online"]));

    jest.setSystemTime(Date.now() + 61 * 60 * 1000);
    await service.reconcileSubscriptions();
    expect(created.map((c) => c.topic)).toEqual(["stream.online"]);
    expect(service.pendingTopicResubscribe.has("b1")).toBe(false);
    expect(service.revokedChannels.has("b1")).toBe(false);
  });

  // YA：cheer 403 且仍有授權證據時，1 小時內 pending 保留不重打，
  // 滿 1 小時補訂並清 cheerForbiddenAt
  it("retries cheer 403 only after one hour (YA)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);
    service.subscribedChannels.add("b1");
    createFailureHandler(
      { id: "channel.cheer.b1" },
      Object.assign(new Error("forbidden"), { statusCode: 403 })
    );
    expect(service.cheerForbiddenAt.has("b1")).toBe(true);

    jest.setSystemTime(Date.now() + 60 * 60 * 1000 - 1);
    await service.reconcileSubscriptions();
    expect(created).toHaveLength(0);
    expect(service.pendingTopicResubscribe.get("b1")).toEqual(new Set(["channel.cheer"]));

    jest.setSystemTime(Date.now() + 1);
    await service.reconcileSubscriptions();
    expect(created.map((c) => c.topic)).toEqual(["channel.cheer"]);
    expect(service.pendingTopicResubscribe.has("b1")).toBe(false);
    expect(service.cheerForbiddenAt.has("b1")).toBe(false);
  });

  // YA：reconcile 查監控頻道失敗（DB 錯誤）整輪跳過，不可當成
  // 「無監控頻道」把既有訂閱全退訂；pending/已訂閱狀態保留，下輪正常
  it("keeps subscriptions when monitored-channel query fails (YA)", async () => {
    // 訊息不可含 timeout/econnreset，db-retry mock 會重試吃掉 Once
    db.channel.findMany.mockRejectedValueOnce(new Error("db connection lost"));
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: null },
    ]);
    service.subscribedChannels.add("b1");
    service.pendingTopicResubscribe.set("b1", new Set(["stream.online"]));
    const stop = jest.fn();
    service.subscriptionObjects.set("b1", [
      { topic: "stream.online", createdAt: Date.now(), subscription: { stop } },
    ]);
    service.callbackUrlPrefix = "https://example.com/api/eventsub/event/";
    const deleteSubscription = jest.fn().mockResolvedValue(undefined);
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest.fn().mockResolvedValue([]),
        })),
        deleteSubscription,
      },
    };
    try {
      await service.reconcileSubscriptions();
      expect(stop).not.toHaveBeenCalled();
      expect(deleteSubscription).not.toHaveBeenCalled();
      expect(created).toHaveLength(0);
      expect(service.subscribedChannels.has("b1")).toBe(true);
      expect(service.pendingTopicResubscribe.get("b1")).toEqual(new Set(["stream.online"]));

      await service.reconcileSubscriptions();
      expect(created.map((c) => c.topic)).toEqual(["stream.online"]);
      expect(service.pendingTopicResubscribe.has("b1")).toBe(false);
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // YA：建立失敗計數滿 24 小時窗重置，快速補訂 timer 重新排程
  it("resets create-failure count after 24h window (YA)", () => {
    for (let i = 0; i < 6; i++) {
      createFailureHandler(
        { id: "stream.online.b9" },
        Object.assign(new Error("boom"), { statusCode: 503 })
      );
      if (service.revokeReconcileTimer) clearTimeout(service.revokeReconcileTimer);
      service.revokeReconcileTimer = null;
    }
    expect(service.createFailureRetries.get("b9:stream.online").count).toBe(6);

    jest.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    createFailureHandler(
      { id: "stream.online.b9" },
      Object.assign(new Error("boom"), { statusCode: 503 })
    );
    expect(service.createFailureRetries.get("b9:stream.online").count).toBe(1);
    expect(service.revokeReconcileTimer).not.toBeNull();
  });

  // YA：reconcile 部分失敗——一頻道核心建立拋錯排 pending，
  // 另一頻道照常訂閱；下輪只補失敗 topic，已存活者不重建
  it("isolates one channel subscribe failure from others (YA)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: null },
      { twitchChannelId: "b2", channelName: "b2", streamer: null },
    ]);
    service.middleware.onStreamOffline = jest.fn(async (channelId: string) => {
      if (channelId === "b1") throw new Error("boom");
      const sub = { stop: jest.fn() };
      created.push({ topic: "stream.offline", channelId, sub });
      return sub;
    });

    await service.reconcileSubscriptions();
    expect(created.map((c) => `${c.channelId}:${c.topic}`).sort()).toEqual([
      "b1:stream.online",
      "b2:stream.offline",
      "b2:stream.online",
    ]);
    expect(service.subscribedChannels.has("b1")).toBe(false);
    expect(service.subscribedChannels.has("b2")).toBe(true);
    expect(service.pendingTopicResubscribe.get("b1")).toEqual(
      new Set(["stream.online", "stream.offline"])
    );

    // 下輪 b1 online 已存活，只補 offline
    for (const entry of service.subscriptionObjects.get("b1")) {
      entry.subscription._twitchSubscriptionData = { id: "tw-x" };
    }
    service.middleware.onStreamOffline = makeSubscriber("stream.offline");
    created = [];
    await service.reconcileSubscriptions();
    expect(created.map((c) => `${c.channelId}:${c.topic}`)).toEqual(["b1:stream.offline"]);
    expect(service.subscribedChannels.has("b1")).toBe(true);
    expect(service.pendingTopicResubscribe.has("b1")).toBe(false);
  });

  // YH：可重試撤銷後本地 entry 已移除，遠端壞列仍要由 sweep 刪掉
  // 再同輪補訂（Twurple revoke 不刪遠端列）；刪除成功重置建立失敗
  // 計數，否則 409 累計達上限後失去快速補訂
  it("sweeps broken remote row after retryable revoke removed local entry (YH)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);
    await service.subscribeToChannel("b1", "b1");
    for (const entry of service.subscriptionObjects.get("b1")) {
      entry.createdAt = Date.now() - 11 * 60 * 1000;
      entry.subscription._twitchSubscriptionData = { id: "tw-x" };
    }
    service.createFailureRetries.set("b1:stream.online", { count: 6, lastAt: Date.now() });
    const prefix = "https://example.com/api/eventsub/event/";
    service.callbackUrlPrefix = prefix;
    const remoteSub = (topic: string, status = "enabled") => ({
      id: `remote-${topic}.b1`,
      type: topic,
      status,
      condition: {},
      _transport: { method: "webhook", callback: `${prefix}${topic}.b1` },
    });
    const deleteSubscription = jest.fn().mockResolvedValue(undefined);
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest
            .fn()
            .mockResolvedValue([
              remoteSub("stream.online", "notification_failures_exceeded"),
              remoteSub("stream.offline"),
              remoteSub("channel.cheer"),
            ]),
        })),
        deleteSubscription,
      },
    };
    created = [];
    try {
      revokeHandler({ id: "stream.online.b1" }, "notification_failures_exceeded");
      // entry 已被 onRevoke 移除，只剩 offline/cheer
      expect(service.subscriptionObjects.get("b1").map((e: { topic: string }) => e.topic)).toEqual([
        "stream.offline",
        "channel.cheer",
      ]);
      await jest.advanceTimersByTimeAsync(60_000);
      await service.reconcilePromise;
      expect(deleteSubscription).toHaveBeenCalledTimes(1);
      expect(deleteSubscription).toHaveBeenCalledWith("remote-stream.online.b1");
      expect(created.map((c) => c.topic)).toEqual(["stream.online"]);
      expect(service.createFailureRetries.has("b1:stream.online")).toBe(false);
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // YH：同一後綴同時有死列與健康列（撤銷後重建成功、死列未清），
  // 不論遠端排序都只刪死列、不誤判遺失重建健康訂閱
  it("deletes dead duplicate row without recreating healthy topic (YH)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);
    await service.subscribeToChannel("b1", "b1");
    for (const entry of service.subscriptionObjects.get("b1")) {
      entry.createdAt = Date.now() - 11 * 60 * 1000;
      entry.subscription._twitchSubscriptionData = { id: "tw-x" };
    }
    const prefix = "https://example.com/api/eventsub/event/";
    service.callbackUrlPrefix = prefix;
    const dropTwitch = jest.fn();
    service.middleware._dropTwitchSubscription = dropTwitch;
    const row = (id: string, topic: string, status = "enabled") => ({
      id,
      type: topic,
      status,
      condition: {},
      _transport: { method: "webhook", callback: `${prefix}${topic}.b1` },
    });
    const healthy = [
      row("remote-stream.online.b1", "stream.online"),
      row("remote-stream.offline.b1", "stream.offline"),
      row("remote-channel.cheer.b1", "channel.cheer"),
    ];
    const dead = row("dead-stream.online.b1", "stream.online", "notification_failures_exceeded");
    let remoteRows = [...healthy, dead];
    const deleteSubscription = jest.fn().mockResolvedValue(undefined);
    service.apiClient = {
      eventSub: {
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest.fn(async () => remoteRows),
        })),
        deleteSubscription,
      },
    };
    created = [];
    try {
      await service.reconcileSubscriptions();
      expect(deleteSubscription).toHaveBeenCalledTimes(1);
      expect(deleteSubscription).toHaveBeenCalledWith("dead-stream.online.b1");
      expect(created).toHaveLength(0);
      // 健康列還在，不可清 Twurple 快取
      expect(dropTwitch).not.toHaveBeenCalled();

      // 死列排在健康列之前，結果相同
      remoteRows = [dead, ...healthy];
      deleteSubscription.mockClear();
      await service.reconcileSubscriptions();
      expect(deleteSubscription).toHaveBeenCalledTimes(1);
      expect(deleteSubscription).toHaveBeenCalledWith("dead-stream.online.b1");
      expect(created).toHaveLength(0);
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // YH：cheer authorization_revoked 只節流 cheer（比照 403 路徑），
  // 不標記整個頻道、不移出 subscribedChannels，滿 1 小時補訂；
  // 核心 topic user_removed 維持全頻道標記
  it("throttles only cheer on authorization_revoked, marks channel on user_removed (YH)", async () => {
    db.channel.findMany.mockResolvedValue([
      { twitchChannelId: "b1", channelName: "b1", streamer: { twitchTokens: [{ id: "t1" }] } },
    ]);
    service.subscribedChannels.add("b1");
    revokeHandler({ id: "channel.cheer.b1" }, "authorization_revoked");
    expect(service.revokedChannels.has("b1")).toBe(false);
    expect(service.subscribedChannels.has("b1")).toBe(true);
    expect(service.cheerForbiddenAt.has("b1")).toBe(true);
    expect(service.pendingTopicResubscribe.get("b1")).toEqual(new Set(["channel.cheer"]));

    // 1 小時內不重打，滿 1 小時補訂
    await service.reconcileSubscriptions();
    expect(created).toHaveLength(0);
    jest.setSystemTime(Date.now() + 60 * 60 * 1000);
    await service.reconcileSubscriptions();
    expect(created.map((c) => c.topic)).toEqual(["channel.cheer"]);
    expect(service.cheerForbiddenAt.has("b1")).toBe(false);

    // 核心 topic 非可重試撤銷維持全頻道標記
    revokeHandler({ id: "stream.online.b1" }, "user_removed");
    expect(service.revokedChannels.has("b1")).toBe(true);
    expect(service.subscribedChannels.has("b1")).toBe(false);
  });

  // YH：退訂刪除失敗（非 404）或列表查詢失敗記入待退訂，
  // 下輪 reconcile 對仍未監控頻道重試，成功後清除；恢復監控
  // 直接清除標記不退訂
  it("retries failed unsubscribe on next reconcile (YH)", async () => {
    const prefix = "https://example.com/api/eventsub/event/";
    service.callbackUrlPrefix = prefix;
    const row = {
      id: "remote-stream.online.b1",
      type: "stream.online",
      status: "enabled",
      condition: { broadcaster_user_id: "b1" },
      _transport: { method: "webhook", callback: `${prefix}stream.online.b1` },
    };
    let listFails = false;
    const deleteSubscription = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("helix 503"), { statusCode: 503 }))
      .mockResolvedValue(undefined);
    service.apiClient = {
      eventSub: {
        getSubscriptionsForUserPaginated: jest.fn(() => ({
          getAll: jest.fn(async () => {
            if (listFails) throw new Error("helix down");
            return [row];
          }),
        })),
        getSubscriptionsPaginated: jest.fn(() => ({
          getAll: jest.fn().mockResolvedValue([]),
        })),
        deleteSubscription,
      },
    };
    db.channel.findMany.mockResolvedValue([]);
    try {
      await service.unsubscribeFromChannel("b1");
      expect(service.pendingUnsubscribeChannels.has("b1")).toBe(true);

      // 下輪 reconcile 重試成功並清除標記
      await service.reconcileSubscriptions();
      expect(deleteSubscription).toHaveBeenCalledTimes(2);
      expect(service.pendingUnsubscribeChannels.has("b1")).toBe(false);

      // 列表查詢失敗同樣記入待退訂
      listFails = true;
      await service.unsubscribeFromChannel("b1");
      expect(service.pendingUnsubscribeChannels.has("b1")).toBe(true);
      listFails = false;

      // 恢復監控：清除標記、不再退訂，照常訂閱
      db.channel.findMany.mockResolvedValue([
        { twitchChannelId: "b1", channelName: "b1", streamer: null },
      ]);
      deleteSubscription.mockClear();
      created = [];
      await service.reconcileSubscriptions();
      expect(service.pendingUnsubscribeChannels.has("b1")).toBe(false);
      expect(deleteSubscription).not.toHaveBeenCalled();
      expect(created.map((c) => c.topic).sort()).toEqual(["stream.offline", "stream.online"]);
    } finally {
      service.apiClient = null;
      service.callbackUrlPrefix = null;
    }
  });

  // YH：verified=false 超過 5 分鐘視失效重建（只 stop 該 topic）；
  // 未滿 5 分鐘與 verified=true 的舊 entry 視存活不重建
  it("rebuilds unverified topic only after five minutes (YH)", async () => {
    await service.subscribeToChannel("b1", "b1");
    const entryOf = (topic: string) =>
      service.subscriptionObjects.get("b1").find((e: { topic: string }) => e.topic === topic);
    for (const entry of service.subscriptionObjects.get("b1")) {
      entry.subscription._twitchSubscriptionData = { id: "tw-x" };
      entry.subscription.verified = true;
      entry.createdAt = Date.now() - 60 * 60 * 1000;
    }
    // verified=true 的舊 entry 視存活
    created = [];
    await service.subscribeToChannel("b1", undefined, new Set(["stream.online"]));
    expect(created).toHaveLength(0);

    // verified=false 未滿 5 分鐘視存活
    const online = entryOf("stream.online");
    online.subscription.verified = false;
    online.createdAt = Date.now() - (5 * 60 * 1000 - 1000);
    await service.subscribeToChannel("b1", undefined, new Set(["stream.online"]));
    expect(created).toHaveLength(0);
    expect(online.subscription.stop).not.toHaveBeenCalled();

    // verified=false 超過 5 分鐘視失效，只重建該 topic
    online.createdAt = Date.now() - (5 * 60 * 1000 + 1000);
    const offlineStop = entryOf("stream.offline").subscription.stop;
    await service.subscribeToChannel("b1", undefined, new Set(["stream.online"]));
    expect(created.map((c) => c.topic)).toEqual(["stream.online"]);
    expect(online.subscription.stop).toHaveBeenCalledTimes(1);
    expect(offlineStop).not.toHaveBeenCalled();
  });
});

// 第 6 輪審查 DJ N3：取消訂閱時 404 忽略，其他 status 記 WARN（type/status）並計數
describe("TwurpleEventSubService unsubscribeFromChannel delete errors (DJ N3)", () => {
  const logMock = logger as unknown as Record<"info" | "warn" | "error" | "debug", jest.Mock>;
  const httpError = (statusCode: number) =>
    Object.assign(new Error(`HTTP ${statusCode}`), { statusCode });

  let deleteSubscription: jest.Mock;

  const prefix = "https://example.com/api/eventsub/event/";
  const ownRow = (id: string, type: string) => ({
    id,
    type,
    condition: { broadcaster_user_id: "b1" },
    _transport: { method: "webhook", callback: `${prefix}${type}.b1` },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    service.unsubscribeDeleteFailures = 0;
    service.subscribedChannels.clear();
    service.subscriptionObjects.clear();
    service.pendingUnsubscribeChannels.clear();
    service.callbackUrlPrefix = prefix;
    deleteSubscription = jest.fn();
    service.apiClient = {
      eventSub: {
        getSubscriptionsForUserPaginated: jest.fn(() => ({
          getAll: jest
            .fn()
            .mockResolvedValue([
              ownRow("s1", "stream.online"),
              ownRow("s2", "stream.offline"),
              ownRow("s3", "channel.cheer"),
            ]),
        })),
        deleteSubscription,
      },
    };
  });

  afterEach(() => {
    service.apiClient = null;
    service.callbackUrlPrefix = null;
    service.subscribedChannels.clear();
    service.pendingUnsubscribeChannels.clear();
    service.unsubscribeDeleteFailures = 0;
  });

  it("ignores 404 but warns with type/status and counts other failures", async () => {
    service.subscribedChannels.add("b1");
    deleteSubscription
      .mockRejectedValueOnce(httpError(404))
      .mockRejectedValueOnce(httpError(503))
      .mockRejectedValueOnce(new Error("socket hang up"));

    await service.unsubscribeFromChannel("b1");

    expect(deleteSubscription).toHaveBeenCalledTimes(3);
    const deleteWarns = logMock.warn.mock.calls.filter(([, msg]) =>
      String(msg).startsWith("Delete subscription failed")
    );
    expect(deleteWarns).toHaveLength(2);
    expect(deleteWarns[0][1]).toContain("type=stream.offline status=503");
    expect(deleteWarns[1][1]).toContain("type=channel.cheer status=unknown");
    expect(logMock.warn.mock.calls.some(([, msg]) => String(msg).includes("status=404"))).toBe(
      false
    );
    expect(service.getStatus().unsubscribeDeleteFailures).toBe(2);
    expect(service.subscribedChannels.has("b1")).toBe(false);
  });

  // YH：只刪本服務 callback 前綴且後綴末段為該頻道的列；別環境
  // 前綴、別頻道後綴、無 callback、condition 不符者一律不刪
  it("deletes only own-prefix rows for the channel (YH)", async () => {
    deleteSubscription.mockResolvedValue(undefined);
    service.apiClient.eventSub.getSubscriptionsForUserPaginated = jest.fn(() => ({
      getAll: jest.fn().mockResolvedValue([
        ownRow("own", "stream.online"),
        {
          // 與本服務前綴等長：slice 後後綴仍對得上，前綴檢查須擋下
          id: "foreign",
          type: "stream.online",
          condition: { broadcaster_user_id: "b1" },
          _transport: {
            method: "webhook",
            callback: "https://staging.com/api/eventsub/event/stream.online.b1",
          },
        },
        {
          id: "other-channel",
          type: "stream.online",
          condition: {},
          _transport: { method: "webhook", callback: `${prefix}stream.online.b2` },
        },
        { id: "no-callback", type: "stream.online", condition: { broadcaster_user_id: "b1" } },
        {
          id: "condition-mismatch",
          type: "stream.online",
          condition: { broadcaster_user_id: "b2" },
          _transport: { method: "webhook", callback: `${prefix}stream.online.b1` },
        },
      ]),
    }));

    await service.unsubscribeFromChannel("b1");

    expect(deleteSubscription).toHaveBeenCalledTimes(1);
    expect(deleteSubscription).toHaveBeenCalledWith("own");
    expect(service.pendingUnsubscribeChannels.has("b1")).toBe(false);
  });

  // YH：callback 前綴未知時 fail-closed 跳過遠端刪除（不盲刪別
  // 環境訂閱），仍移出 subscribedChannels 且不記入待退訂
  it("skips remote delete when callback prefix unknown (YH)", async () => {
    service.callbackUrlPrefix = null;
    service.subscribedChannels.add("b1");
    deleteSubscription.mockResolvedValue(undefined);

    await service.unsubscribeFromChannel("b1");

    expect(deleteSubscription).not.toHaveBeenCalled();
    expect(service.subscribedChannels.has("b1")).toBe(false);
    expect(service.pendingUnsubscribeChannels.has("b1")).toBe(false);
  });

  it("does not warn or count when every delete succeeds or 404s", async () => {
    deleteSubscription.mockResolvedValueOnce(undefined).mockRejectedValue(httpError(404));

    await service.unsubscribeFromChannel("b1");

    expect(logMock.warn).not.toHaveBeenCalled();
    expect(service.getStatus().unsubscribeDeleteFailures).toBe(0);
  });
});

// 第 6 輪審查 KG/KU：initialize 重試不重複 apply、失敗不設 isInitialized
describe("TwurpleEventSubService initialize retry (KG)", () => {
  it("markAsReady 連續失敗後可重新 initialize，apply 只呼叫一次", async () => {
    const { importTwurpleApi, importTwurpleEventSub } = jest.requireMock(
      "../../utils/esm-import"
    ) as { importTwurpleApi: jest.Mock; importTwurpleEventSub: jest.Mock };
    const { twurpleAuthService } = jest.requireMock("../twurple-auth.service") as {
      twurpleAuthService: Record<string, jest.Mock>;
    };
    twurpleAuthService.getAppAuthProvider = jest.fn().mockResolvedValue({});
    importTwurpleApi.mockResolvedValue({ ApiClient: class {} });

    const apply = jest.fn().mockResolvedValue(undefined);
    const markAsReady = jest.fn().mockRejectedValue(new Error("network down"));
    const middlewareCtor = jest.fn().mockImplementation(() => ({
      apply,
      markAsReady,
      onRevoke: jest.fn(),
      onSubscriptionCreateFailure: jest.fn(),
    }));
    importTwurpleEventSub.mockResolvedValue({ EventSubMiddleware: middlewareCtor });
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);

    service.isInitialized = false;
    service.middleware = null;
    service.middlewareApplied = false;
    if (service.reconcileTimer) clearInterval(service.reconcileTimer);
    service.reconcileTimer = null;

    const config = { secret: "test-secret-1234567890", hostName: "https://example.com" };
    jest.useFakeTimers();
    try {
      const first = service.initialize({ post: jest.fn(), use: jest.fn() }, config);
      const firstAssertion = expect(first).rejects.toThrow("network down");
      await jest.advanceTimersByTimeAsync(60_000);
      await firstAssertion;
      expect(markAsReady).toHaveBeenCalledTimes(5);
      expect(service.getStatus().initialized).toBe(false);
      expect(apply).toHaveBeenCalledTimes(1);

      markAsReady.mockResolvedValue(undefined);
      await service.initialize({ post: jest.fn(), use: jest.fn() }, config);
      expect(service.getStatus().initialized).toBe(true);
      // 重試沿用已 apply 的 middleware：不重建、不重複掛路由
      expect(middlewareCtor).toHaveBeenCalledTimes(1);
      expect(apply).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
      if (service.reconcileTimer) clearInterval(service.reconcileTimer);
      service.reconcileTimer = null;
      service.isInitialized = false;
      service.middleware = null;
      service.middlewareApplied = false;
    }
  });

  // UU：TQ webhook 入口守衛與 callbackUrlPrefix 組字要有真 express 測試，
  // 否則兩個 app.post 全刪測試仍綠（匿名刪訂閱/無簽名大 body 防護失效無人知）
  it("guards webhook entry points and builds callbackUrlPrefix (UU)", async () => {
    const { importTwurpleApi, importTwurpleEventSub } = jest.requireMock(
      "../../utils/esm-import"
    ) as { importTwurpleApi: jest.Mock; importTwurpleEventSub: jest.Mock };
    const { twurpleAuthService } = jest.requireMock("../twurple-auth.service") as {
      twurpleAuthService: Record<string, jest.Mock>;
    };
    twurpleAuthService.getAppAuthProvider = jest.fn().mockResolvedValue({});
    importTwurpleApi.mockResolvedValue({ ApiClient: class {} });
    const reached = jest.fn();
    const apply = jest.fn(async (app: express.Application) => {
      app.post("/api/eventsub/event/:id", (_req, res) => {
        reached();
        res.status(200).end("ok");
      });
    });
    importTwurpleEventSub.mockResolvedValue({
      EventSubMiddleware: jest.fn().mockImplementation(() => ({
        apply,
        markAsReady: jest.fn().mockResolvedValue(undefined),
        onRevoke: jest.fn(),
        onSubscriptionCreateFailure: jest.fn(),
      })),
    });
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    service.isInitialized = false;
    service.middleware = null;
    service.middlewareApplied = false;
    if (service.reconcileTimer) clearInterval(service.reconcileTimer);
    service.reconcileTimer = null;
    try {
      const app = express();
      await service.initialize(app, {
        secret: "test-secret-1234567890",
        hostName: "https://example.com",
      });
      expect(service.callbackUrlPrefix).toBe("https://example.com/api/eventsub/event/");

      // legacy /:id 匿名刪訂閱入口固定 404
      await request(app).post("/api/eventsub/stream.online.b1").send({}).expect(404);
      // 無簽名標頭擋在 Twurple handler 前
      await request(app).post("/api/eventsub/event/stream.online.b1").send("{}").expect(400);
      expect(reached).not.toHaveBeenCalled();
      // 有簽名但 body 超過 256KB 回 413，不讀 stream
      await request(app)
        .post("/api/eventsub/event/stream.online.b1")
        .set("twitch-eventsub-message-signature", "sha256=deadbeef")
        .set("Content-Type", "application/json")
        .send("x".repeat(256 * 1024 + 1))
        .expect(413);
      expect(reached).not.toHaveBeenCalled();
      // 合法請求放行到 handler
      await request(app)
        .post("/api/eventsub/event/stream.online.b1")
        .set("twitch-eventsub-message-signature", "sha256=deadbeef")
        .set("Content-Type", "application/json")
        .send("{}")
        .expect(200);
      expect(reached).toHaveBeenCalledTimes(1);
    } finally {
      if (service.reconcileTimer) clearInterval(service.reconcileTimer);
      service.reconcileTimer = null;
      service.isInitialized = false;
      service.middleware = null;
      service.middlewareApplied = false;
      service.callbackUrlPrefix = null;
    }
  });

  // UX：Twurple handler next(e)（假簽名非 JSON 的 SyntaxError）與 %FF
  // 解碼失敗不得落到 Express 預設處理逐筆 console.error 印 stack，
  // 應由 prefix error handler 回 400
  it("handles EventSub route errors with 400 instead of default handler (UX)", async () => {
    const { importTwurpleApi, importTwurpleEventSub } = jest.requireMock(
      "../../utils/esm-import"
    ) as { importTwurpleApi: jest.Mock; importTwurpleEventSub: jest.Mock };
    const { twurpleAuthService } = jest.requireMock("../twurple-auth.service") as {
      twurpleAuthService: Record<string, jest.Mock>;
    };
    twurpleAuthService.getAppAuthProvider = jest.fn().mockResolvedValue({});
    importTwurpleApi.mockResolvedValue({ ApiClient: class {} });
    const apply = jest.fn(async (app: express.Application) => {
      app.post("/api/eventsub/event/:id", (_req, _res, next) => {
        next(new SyntaxError("Unexpected token"));
      });
    });
    importTwurpleEventSub.mockResolvedValue({
      EventSubMiddleware: jest.fn().mockImplementation(() => ({
        apply,
        markAsReady: jest.fn().mockResolvedValue(undefined),
        onRevoke: jest.fn(),
        onSubscriptionCreateFailure: jest.fn(),
      })),
    });
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    service.isInitialized = false;
    service.middleware = null;
    service.middlewareApplied = false;
    if (service.reconcileTimer) clearInterval(service.reconcileTimer);
    service.reconcileTimer = null;
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const app = express();
      await service.initialize(app, {
        secret: "test-secret-1234567890",
        hostName: "https://example.com",
      });

      await request(app)
        .post("/api/eventsub/event/stream.online.b1")
        .set("twitch-eventsub-message-signature", "sha256=deadbeef")
        .set("Content-Type", "application/json")
        .send("not-json")
        .expect(400, "Not OK");
      // %FF 路由參數解碼失敗（無簽名標頭也觸發）同樣回 400
      await request(app).post("/api/eventsub/event/%FF").send("{}").expect(400, "Not OK");
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
      if (service.reconcileTimer) clearInterval(service.reconcileTimer);
      service.reconcileTimer = null;
      service.isInitialized = false;
      service.middleware = null;
      service.middlewareApplied = false;
      service.callbackUrlPrefix = null;
    }
  });
});
