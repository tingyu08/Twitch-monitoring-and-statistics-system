// 第 6 輪審查 WL（ARC-3）：channel.update 只在 shared/eventsub 模式訂閱
// （job 模式不訂，見 twurple-eventsub.service.test.ts）。EVENTSUB_WRITES_SESSION
// 在模組載入時決定，所以獨立成一個測試檔；v2 revoke 對應物件測試移來這裡。
jest.mock("../../db/prisma", () => ({
  prisma: {
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
    channel: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    streamSession: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
    streamMetric: { aggregate: jest.fn(), findFirst: jest.fn() },
  },
}));

jest.mock("../../utils/logger", () => ({
  twurpleLoggerOptions: () => ({ minLevel: "error" }),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: (operation: () => Promise<unknown>) => operation(),
}));

jest.mock("../../utils/esm-import", () => ({
  importTwurpleApi: jest.fn(),
  importTwurpleEventSub: jest.fn(),
}));

jest.mock("../twurple-auth.service", () => ({
  twurpleAuthService: {},
}));

jest.mock("../websocket.gateway", () => ({
  webSocketGateway: { broadcastStreamStatus: jest.fn() },
}));

jest.mock("../../utils/job-write-guard", () => ({
  runWithWriteGuard: jest.fn((_key: string, fn: () => Promise<unknown>) => fn()),
}));

jest.mock("../../config/session-write-authority", () => ({
  getSessionWriteAuthority: jest.fn(() => "eventsub"),
}));

jest.mock("../../constants", () => ({
  WriteGuardKeys: {
    STREAM_SESSION_END: "end",
    STREAM_SESSION_CREATE: "create",
    STREAM_SESSION_UPDATE: "update",
  },
  CacheTags: { VIEWER_CHANNELS: "viewer:channels" },
}));

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { invalidateTag: jest.fn().mockResolvedValue(1) },
}));

import { twurpleEventSubService } from "../twurple-eventsub.service";
import { eventSubServiceAccess } from "../../../test-helpers/eventsub-service-access";
import { prisma } from "../../db/prisma";
import { webSocketGateway } from "../websocket.gateway";

const service = eventSubServiceAccess(twurpleEventSubService) as any;
const db = prisma as unknown as { channel: { findMany: jest.Mock } };

describe("TwurpleEventSubService channel.update in eventsub mode (WL)", () => {
  let created: Array<{ topic: string; sub: { stop: jest.Mock } }>;
  // ADN：捕捉訂閱 callback，驗證接線到正確 handler（拆分後跨檔）
  let callbacks: Record<string, (event: never) => Promise<void>>;

  const makeSubscriber = (topic: string) =>
    jest.fn(async (_channelId: string, callback: (event: never) => Promise<void>) => {
      callbacks[topic] = callback;
      const sub = { stop: jest.fn() };
      created.push({ topic, sub });
      return sub;
    });

  beforeEach(() => {
    jest.clearAllMocks();
    created = [];
    callbacks = {};
    service.middleware = {
      onStreamOnline: makeSubscriber("stream.online"),
      onStreamOffline: makeSubscriber("stream.offline"),
      onChannelUpdate: makeSubscriber("channel.update"),
      onChannelCheer: makeSubscriber("channel.cheer"),
    };
    service.isInitialized = true;
    service.apiClient = null;
    service.callbackUrlPrefix = null;
    service.subscribedChannels.clear();
    service.revokedChannels.clear();
    service.pendingTopicResubscribe.clear();
    service.subscriptionObjects.clear();
  });

  afterEach(() => {
    service.middleware = null;
    service.apiClient = null;
    service.callbackUrlPrefix = null;
    service.isInitialized = false;
    service.subscribedChannels.clear();
    service.subscriptionObjects.clear();
  });

  it("subscribes channel.update along with the core topics", async () => {
    await service.subscribeToChannel("b1", "b1");

    expect(created.map((c) => c.topic)).toEqual([
      "stream.online",
      "stream.offline",
      "channel.update",
      "channel.cheer",
    ]);
  });

  it("treats a channel.update.v2 revoke as the channel.update object", async () => {
    await service.subscribeToChannel("b1", "b1");
    const oldUpdate = created.find((c) => c.topic === "channel.update")!.sub;

    await service.subscribeToChannel("b1", undefined, new Set(["channel.update.v2"]));

    expect(oldUpdate.stop).toHaveBeenCalledTimes(1);
    expect(service.subscriptionObjects.get("b1")).toHaveLength(4);
  });

  // YA：eventsub 模式遠端比對以 channel.update.v2.<id> 對應本地
  // channel.update——v2 列存在不重建不刪除（job mode 刪列邏輯不可
  // 誤套），v2 列遺失只補訂 channel.update
  it("reconciles channel.update against remote v2 row (YA)", async () => {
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
    const remoteSub = (topic: string) => ({
      id: `remote-${topic}.b1`,
      type: topic,
      status: "enabled",
      condition: {},
      _transport: { method: "webhook", callback: `${prefix}${topic}.b1` },
    });
    let remoteRows = [
      remoteSub("stream.online"),
      remoteSub("stream.offline"),
      remoteSub("channel.update.v2"),
      remoteSub("channel.cheer"),
    ];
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

    await service.reconcileSubscriptions();
    expect(created).toHaveLength(0);
    expect(deleteSubscription).not.toHaveBeenCalled();

    remoteRows = remoteRows.filter((row) => row.type !== "channel.update.v2");
    await service.reconcileSubscriptions();
    expect(created.map((c) => c.topic)).toEqual(["channel.update"]);
    expect(deleteSubscription).not.toHaveBeenCalled();
    expect(service.pendingTopicResubscribe.has("b1")).toBe(false);
    expect(service.subscriptionObjects.get("b1")).toHaveLength(4);
  });

  // ADN：四 topic callback 接線（online/offline/update 在此、cheer 在
  // service 測試檔）。接反或 this 綁錯時 handler 效果不符，測試須紅。
  it("wires online/offline/update callbacks to their handlers (ADN)", async () => {
    const dbAny = prisma as unknown as {
      $transaction: jest.Mock;
      channel: { findUnique: jest.Mock };
      streamSession: { findFirst: jest.Mock; update: jest.Mock };
    };
    const channel = {
      id: "c1",
      streamerId: null,
      channelName: "demo",
      twitchChannelId: "b1",
      isLive: false,
      isMonitored: true,
      currentViewerCount: null,
      currentStreamStartedAt: null,
      currentGameName: null,
    };
    dbAny.channel.findUnique.mockResolvedValue(channel);
    const txChannelUpdateMany = jest.fn().mockResolvedValue({ count: 1 });
    const txSessionCreate = jest.fn().mockResolvedValue({});
    dbAny.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        channel: { updateMany: txChannelUpdateMany },
        streamSession: {
          findFirst: jest.fn().mockResolvedValue(null),
          create: txSessionCreate,
        },
      })
    );

    await service.subscribeToChannel("b1", "demo");
    expect(Object.keys(callbacks).sort()).toEqual([
      "channel.cheer",
      "channel.update",
      "stream.offline",
      "stream.online",
    ]);

    const startedAt = new Date("2026-12-26T00:00:00Z");
    await callbacks["stream.online"]({
      broadcasterId: "b1",
      broadcasterDisplayName: "Demo",
      startDate: startedAt,
    } as never);
    expect(txSessionCreate).toHaveBeenCalledTimes(1);
    expect(webSocketGateway.broadcastStreamStatus).toHaveBeenCalledWith(
      "stream.online",
      expect.objectContaining({ channelId: "c1", twitchChannelId: "b1", startedAt })
    );

    jest.clearAllMocks();
    dbAny.channel.findUnique.mockResolvedValue(channel);
    dbAny.streamSession.findFirst.mockResolvedValue({ id: "s1" });
    dbAny.streamSession.update.mockResolvedValue({});
    await callbacks["channel.update"]({
      broadcasterId: "b1",
      broadcasterDisplayName: "Demo",
      streamTitle: "新標題",
      categoryName: "新分類",
    } as never);
    expect(dbAny.streamSession.update).toHaveBeenCalledWith({
      where: { id: "s1" },
      data: { title: "新標題", category: "新分類" },
    });
    expect(webSocketGateway.broadcastStreamStatus).not.toHaveBeenCalled();

    jest.clearAllMocks();
    dbAny.channel.findUnique.mockResolvedValue(channel);
    dbAny.streamSession.findFirst.mockResolvedValue(null);
    await callbacks["stream.offline"]({
      broadcasterId: "b1",
      broadcasterDisplayName: "Demo",
    } as never);
    expect(dbAny.channel.findUnique).toHaveBeenCalledWith({
      where: { twitchChannelId: "b1" },
    });
    expect(dbAny.streamSession.findFirst).toHaveBeenCalled();
    expect(dbAny.streamSession.update).not.toHaveBeenCalled();
    expect(webSocketGateway.broadcastStreamStatus).not.toHaveBeenCalled();
  });
});
