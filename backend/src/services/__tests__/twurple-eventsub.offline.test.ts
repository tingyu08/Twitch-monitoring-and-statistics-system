// 第 6 輪審查 BM：Twurple EventSub 下播路徑也要用 stream_metrics 真平均寫回
// avgViewers。EVENTSUB_WRITES_SESSION 在模組載入時決定，需要 authority 不是 "job"，
// 所以獨立成一個測試檔。
jest.mock("../../db/prisma", () => ({
  prisma: {
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
    channel: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    streamSession: {
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
    },
    streamMetric: { aggregate: jest.fn(), findFirst: jest.fn() },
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
  WriteGuardKeys: { STREAM_SESSION_END: "end", STREAM_SESSION_CREATE: "create" },
  CacheTags: {
    REVENUE_BITS_AGG: "revenue:bits-agg",
    VIEWER_CHANNELS: "viewer:channels",
    LIVE_CHANNELS_SNAPSHOT: "channels:live-snapshot",
  },
}));

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: {
    invalidateTag: jest.fn().mockResolvedValue(1),
  },
}));

import { twurpleEventSubService } from "../twurple-eventsub.service";
import { eventSubServiceAccess } from "../../../test-helpers/eventsub-service-access";
import { prisma } from "../../db/prisma";
import { cacheManager } from "../../utils/cache-manager";
import { webSocketGateway } from "../websocket.gateway";
import {
  getLastEventSubStreamOfflineAt,
  recordEventSubStreamOffline,
  resetStreamTransitionTracker,
  shouldEmitStreamOffline,
  shouldEmitStreamOnline,
  streamOfflineLastEmittedAt,
  streamOnlineLastEmittedAt,
} from "../../utils/stream-transition-tracker";

const service = eventSubServiceAccess(twurpleEventSubService) as unknown as {
  handleStreamOffline: (twitchChannelId: string) => Promise<void>;
  handleStreamOnline: (
    twitchChannelId: string,
    data: { displayName: string; startedAt: Date }
  ) => Promise<void>;
};
const db = prisma as unknown as {
  $transaction: jest.Mock;
  channel: { findUnique: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
  streamSession: {
    findFirst: jest.Mock;
    update: jest.Mock;
    updateMany: jest.Mock;
    findUnique: jest.Mock;
    create: jest.Mock;
  };
  streamMetric: { aggregate: jest.Mock; findFirst: jest.Mock };
};

describe("TwurpleEventSubService handleStreamOffline avgViewers (BM N3)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.channel.findUnique.mockResolvedValue({
      id: "c1",
      channelName: "demo",
      isMonitored: true,
      currentStreamStartedAt: new Date(Date.now() - 3600 * 1000),
    });
    db.streamSession.findFirst.mockResolvedValue({
      id: "s1",
      channelId: "c1",
      startedAt: new Date(Date.now() - 3600 * 1000),
      endedAt: null,
    });
    db.streamSession.update.mockImplementation((args: unknown) => args);
    // WL：結束走 stream-session.service 條件寫入；同場信任時刻不查 lastMetric
    db.streamSession.updateMany.mockResolvedValue({ count: 1 });
    db.streamMetric.findFirst.mockResolvedValue(null);
    db.channel.update.mockImplementation((args: unknown) => args);
    // 第 6 輪審查 EU：online 改 interactive transaction，mock 須執行 callback
    db.$transaction.mockImplementation((arg: unknown) =>
      typeof arg === "function"
        ? (arg as (tx: unknown) => Promise<unknown>)(db)
        : Promise.all(arg as Promise<unknown>[])
    );
    db.channel.updateMany.mockResolvedValue({ count: 1 });
  });

  it("writes the true metrics average when ending the session", async () => {
    db.streamMetric.aggregate.mockResolvedValue({ _avg: { viewerCount: 42.2 } });

    await service.handleStreamOffline("t1");

    expect(db.streamMetric.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { streamSessionId: "s1" } })
    );
    expect(db.streamSession.updateMany).toHaveBeenCalledWith({
      where: { id: "s1", endedAt: null },
      data: {
        endedAt: expect.any(Date),
        durationSeconds: expect.any(Number),
        avgViewers: 42,
      },
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing avgViewers when the session has no metrics", async () => {
    db.streamMetric.aggregate.mockResolvedValue({ _avg: { viewerCount: null } });

    await service.handleStreamOffline("t1");

    expect(db.streamSession.updateMany).toHaveBeenCalledTimes(1);
    expect(db.streamSession.updateMany.mock.calls[0][0].data).not.toHaveProperty("avgViewers");
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe("TwurpleEventSubService handleStreamOffline shared transition record (review-r6-EI)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetStreamTransitionTracker();
    db.channel.findUnique.mockResolvedValue({
      id: "c1",
      channelName: "demo",
      isMonitored: true,
      currentStreamStartedAt: new Date(Date.now() - 3600 * 1000),
    });
    db.streamSession.update.mockImplementation((args: unknown) => args);
    // WL：結束走 stream-session.service 條件寫入；同場信任時刻不查 lastMetric
    db.streamSession.updateMany.mockResolvedValue({ count: 1 });
    db.streamMetric.findFirst.mockResolvedValue(null);
    db.channel.update.mockImplementation((args: unknown) => args);
    // 第 6 輪審查 EU：online 改 interactive transaction，mock 須執行 callback
    db.$transaction.mockImplementation((arg: unknown) =>
      typeof arg === "function"
        ? (arg as (tx: unknown) => Promise<unknown>)(db)
        : Promise.all(arg as Promise<unknown>[])
    );
    db.channel.updateMany.mockResolvedValue({ count: 1 });
    db.streamMetric.aggregate.mockResolvedValue({ _avg: { viewerCount: null } });
  });

  it("records the EventSub offline time and offline debounce after a successful write", async () => {
    db.streamSession.findFirst.mockResolvedValue({
      id: "s1",
      channelId: "c1",
      startedAt: new Date(Date.now() - 3600 * 1000),
      endedAt: null,
    });

    await service.handleStreamOffline("t1");

    expect(getLastEventSubStreamOfflineAt("c1")).toEqual(expect.any(Number));
    expect(streamOfflineLastEmittedAt.has("c1")).toBe(true);
  });

  it("does not record when there was no open session to end", async () => {
    db.streamSession.findFirst.mockResolvedValue(null);

    await service.handleStreamOffline("t1");

    expect(getLastEventSubStreamOfflineAt("c1")).toBeUndefined();
    expect(streamOfflineLastEmittedAt.has("c1")).toBe(false);
  });

  it("records the online debounce and clears the offline record after creating a session", async () => {
    recordEventSubStreamOffline("c1");
    db.streamSession.findFirst.mockResolvedValue(null);
    db.streamSession.create.mockImplementation((args: unknown) => args);

    await service.handleStreamOnline("t1", { displayName: "Demo", startedAt: new Date() });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(streamOnlineLastEmittedAt.has("c1")).toBe(true);
    expect(streamOfflineLastEmittedAt.has("c1")).toBe(false);
    expect(getLastEventSubStreamOfflineAt("c1")).toBeUndefined();
  });

  // 第 6 輪審查 EO：session 模式下停用頻道的 online 事件不可建 session 或寫 isLive
  it("does not create a session for an unmonitored channel (review-r6-EO)", async () => {
    db.channel.findUnique.mockResolvedValue({ id: "c1", channelName: "demo", isMonitored: false });
    db.streamSession.findFirst.mockResolvedValue(null);

    await service.handleStreamOnline("t1", { displayName: "Demo", startedAt: new Date() });

    expect(db.streamSession.findFirst).not.toHaveBeenCalled();
    expect(db.streamSession.create).not.toHaveBeenCalled();
    expect(db.channel.update).not.toHaveBeenCalled();
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(webSocketGateway.broadcastStreamStatus).not.toHaveBeenCalled();
  });

  // 第 6 輪審查 EJ：Helix 先偵測到、EventSub 晚到時不可重複推播或污染寬限期記錄
  const broadcasts = (type: string) =>
    (webSocketGateway.broadcastStreamStatus as jest.Mock).mock.calls.filter(
      ([t]: [string]) => t === type
    );

  it("does not toast again when Helix already pushed stream.online (review-r6-EJ)", async () => {
    expect(shouldEmitStreamOnline("c1")).toBe(true); // Helix 先推播
    db.streamSession.findFirst.mockResolvedValue(null);
    db.streamSession.create.mockImplementation((args: unknown) => args);

    await service.handleStreamOnline("t1", { displayName: "Demo", startedAt: new Date() });

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    // 第 6 輪審查 EK：不跳 toast（notify:false），但開台狀態仍推給前端
    expect(broadcasts("stream.online")).toHaveLength(1);
    expect(broadcasts("stream.online")[0][1]).toEqual(
      expect.objectContaining({ channelId: "c1", notify: false })
    );
  });

  // 第 6 輪審查 EK：開台被防抖擋下時前端仍須收到狀態事件，否則最久要等 Helix 輪詢才顯示開台
  it("still sends a state-only stream.online when the debounce blocks it (review-r6-EK)", async () => {
    expect(shouldEmitStreamOnline("c1")).toBe(true); // 窗口內已通知過（假 offline/online 抖動）
    db.streamSession.findFirst.mockResolvedValue(null);
    db.streamSession.create.mockImplementation((args: unknown) => args);
    const startedAt = new Date();

    await service.handleStreamOnline("t1", { displayName: "Demo", startedAt });

    const calls = broadcasts("stream.online");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual({
      channelId: "c1",
      channelName: "demo",
      twitchChannelId: "t1",
      displayName: "Demo",
      startedAt,
      notify: false,
    });
  });

  it("does not push or record a late EventSub offline after Helix (review-r6-EJ)", async () => {
    expect(shouldEmitStreamOffline("c1")).toBe(true); // Helix 先推播
    db.streamSession.findFirst.mockResolvedValue({
      id: "s1",
      channelId: "c1",
      startedAt: new Date(Date.now() - 3600 * 1000),
      endedAt: null,
    });

    await service.handleStreamOffline("t1");

    expect(db.$transaction).toHaveBeenCalledTimes(1); // session 仍照常結束
    expect(broadcasts("stream.offline")).toHaveLength(0);
    expect(getLastEventSubStreamOfflineAt("c1")).toBeUndefined();
  });

  // 第 6 輪審查 EU：online 處理中頻道被 cleanup 停用（條件寫入 count=0）時
  // 不可建 session、不可推播，避免停用頻道留下殭屍 isLive 與 open session
  it("does not create a session when the channel is disabled mid-online (review-r6-EU)", async () => {
    db.streamSession.findFirst.mockResolvedValue(null);
    db.channel.updateMany.mockResolvedValue({ count: 0 });

    await service.handleStreamOnline("t1", { displayName: "Demo", startedAt: new Date() });

    expect(db.channel.updateMany).toHaveBeenCalledWith({
      where: { id: "c1", isMonitored: true },
      // TH：開台清上一場殘留 title/game/viewer，避免假 0/舊值
      data: {
        isLive: true,
        currentStreamStartedAt: expect.any(Date),
        currentTitle: null,
        currentGameName: null,
        currentViewerCount: null,
      },
    });
    expect(db.streamSession.create).not.toHaveBeenCalled();
    expect(broadcasts("stream.online")).toHaveLength(0);
    expect(streamOnlineLastEmittedAt.has("c1")).toBe(false);
  });

  // 第 6 輪審查 EU：停用頻道的 offline 照常關 session，但不推播、不記防抖與
  // EventSub 下播時間（寬限窗口會壓掉重新啟用後的首查開台發現）
  it("ends the session silently for an unmonitored channel offline (review-r6-EU)", async () => {
    db.channel.findUnique.mockResolvedValue({ id: "c1", channelName: "demo", isMonitored: false });
    db.streamSession.findFirst.mockResolvedValue({
      id: "s1",
      channelId: "c1",
      startedAt: new Date(Date.now() - 3600 * 1000),
      endedAt: null,
    });

    await service.handleStreamOffline("t1");

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(broadcasts("stream.offline")).toHaveLength(0);
    expect(getLastEventSubStreamOfflineAt("c1")).toBeUndefined();
    expect(streamOfflineLastEmittedAt.has("c1")).toBe(false);
  });

  // 第 6 輪審查 FF/AEK：DB 真的改變狀態就清直播快照（不清清單本體），含防抖/停用靜默路徑
  it("invalidates viewer channels cache on online and offline writes (FF)", async () => {
    db.streamSession.findFirst.mockResolvedValue(null);
    db.streamSession.create.mockImplementation((args: unknown) => args);

    await service.handleStreamOnline("t1", { displayName: "Demo", startedAt: new Date() });

    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("channels:live-snapshot");
    expect(cacheManager.invalidateTag).not.toHaveBeenCalledWith("viewer:channels");
    // 清快取在推播之前
    expect((cacheManager.invalidateTag as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (webSocketGateway.broadcastStreamStatus as jest.Mock).mock.invocationCallOrder[0]
    );

    (cacheManager.invalidateTag as jest.Mock).mockClear();
    db.streamSession.findFirst.mockResolvedValue({
      id: "s1",
      channelId: "c1",
      startedAt: new Date(Date.now() - 3600 * 1000),
      endedAt: null,
    });

    await service.handleStreamOffline("t1");

    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("channels:live-snapshot");
    expect(cacheManager.invalidateTag).not.toHaveBeenCalledWith("viewer:channels");
  });

  it("still invalidates when offline is debounced or unmonitored, but not when nothing changed (FF)", async () => {
    // 防抖擋下推播，DB 已改變仍要清
    expect(shouldEmitStreamOffline("c1")).toBe(true);
    db.streamSession.findFirst.mockResolvedValue({
      id: "s1",
      channelId: "c1",
      startedAt: new Date(Date.now() - 3600 * 1000),
      endedAt: null,
    });
    await service.handleStreamOffline("t1");
    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("channels:live-snapshot");
    expect(cacheManager.invalidateTag).not.toHaveBeenCalledWith("viewer:channels");

    // 停用頻道靜默寫入仍要清
    (cacheManager.invalidateTag as jest.Mock).mockClear();
    db.channel.findUnique.mockResolvedValue({ id: "c1", channelName: "demo", isMonitored: false });
    await service.handleStreamOffline("t1");
    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("channels:live-snapshot");
    expect(cacheManager.invalidateTag).not.toHaveBeenCalledWith("viewer:channels");

    // 沒有 open session、DB 沒變：不清
    (cacheManager.invalidateTag as jest.Mock).mockClear();
    db.channel.findUnique.mockResolvedValue({
      id: "c1",
      channelName: "demo",
      isMonitored: true,
      currentStreamStartedAt: new Date(Date.now() - 3600 * 1000),
    });
    db.streamSession.findFirst.mockResolvedValue(null);
    await service.handleStreamOffline("t1");
    expect(cacheManager.invalidateTag).not.toHaveBeenCalled();
  });

  it("still broadcasts when cache invalidation fails (FF)", async () => {
    (cacheManager.invalidateTag as jest.Mock).mockRejectedValueOnce(new Error("redis down"));
    db.streamSession.findFirst.mockResolvedValue({
      id: "s1",
      channelId: "c1",
      startedAt: new Date(Date.now() - 3600 * 1000),
      endedAt: null,
    });

    await service.handleStreamOffline("t1");

    expect(broadcasts("stream.offline")).toHaveLength(1);
  });

  // 第 6 輪審查 WL（ARC-3）：孤兒場次（channel 目前場次與 session 不符）
  // 套 lastMetric 上限，中斷數天的時長不灌大
  it("caps an orphaned session at the last metric (WL)", async () => {
    const startedAt = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    const lastMetricAt = new Date(startedAt.getTime() + 55 * 60 * 1000);
    db.channel.findUnique.mockResolvedValue({
      id: "c1",
      channelName: "demo",
      isMonitored: true,
      currentStreamStartedAt: null,
    });
    db.streamSession.findFirst.mockResolvedValue({
      id: "s1",
      channelId: "c1",
      startedAt,
      endedAt: null,
    });
    db.streamMetric.findFirst.mockResolvedValue({ timestamp: lastMetricAt });

    await service.handleStreamOffline("t1");

    expect(db.streamSession.updateMany).toHaveBeenCalledWith({
      where: { id: "s1", endedAt: null },
      data: { endedAt: lastMetricAt, durationSeconds: 55 * 60 },
    });
    expect(broadcasts("stream.offline")[0][1]).toEqual(
      expect.objectContaining({ durationSeconds: 55 * 60 })
    );
  });

  // WL：同場即時 offline 信任事件時刻，metrics 停採也不低估、不查 lastMetric
  it("trusts the event time for the current stream even if metrics stalled (WL)", async () => {
    db.streamSession.findFirst.mockResolvedValue({
      id: "s1",
      channelId: "c1",
      startedAt: new Date(Date.now() - 3600 * 1000),
      endedAt: null,
    });

    await service.handleStreamOffline("t1");

    expect(db.streamMetric.findFirst).not.toHaveBeenCalled();
    const data = db.streamSession.updateMany.mock.calls[0][0].data;
    expect(data.durationSeconds).toBeGreaterThanOrEqual(3595);
    expect(data.durationSeconds).toBeLessThanOrEqual(3605);
  });
});
