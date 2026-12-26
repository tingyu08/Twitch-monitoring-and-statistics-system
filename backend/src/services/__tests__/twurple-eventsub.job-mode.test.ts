// 第 6 輪審查 EJ：SESSION_WRITE_AUTHORITY=job 時 EventSub 只寫 channel.isLive，
// 必須條件寫入並過共用防抖，Helix 先偵測到時晚到的 EventSub 不可重複推播。
// EVENTSUB_WRITES_SESSION 在模組載入時決定，所以獨立成一個測試檔。
jest.mock("../../db/prisma", () => ({
  prisma: {
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
    channel: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    streamSession: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
    streamMetric: { aggregate: jest.fn() },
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
  getSessionWriteAuthority: jest.fn(() => "job"),
}));

jest.mock("../../constants", () => ({
  WriteGuardKeys: { STREAM_SESSION_END: "end", STREAM_SESSION_CREATE: "create" },
  CacheTags: { REVENUE_BITS_AGG: "revenue:bits-agg", VIEWER_CHANNELS: "viewer:channels" },
}));

jest.mock("../../utils/cache-manager", () => ({
  cacheManager: {
    invalidateTag: jest.fn().mockResolvedValue(1),
  },
}));

import { twurpleEventSubService } from "../twurple-eventsub.service";
import { eventSubServiceAccess } from "../../../test-helpers/eventsub-service-access";
import { prisma } from "../../db/prisma";
import { webSocketGateway } from "../websocket.gateway";
import {
  getLastEventSubStreamOfflineAt,
  markStreamOnlineTransition,
  resetStreamTransitionTracker,
  shouldEmitStreamOffline,
  shouldEmitStreamOnline,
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
};

const broadcasts = (type: string) =>
  (webSocketGateway.broadcastStreamStatus as jest.Mock).mock.calls.filter(
    ([t]: [string]) => t === type
  );

describe("TwurpleEventSubService job mode shared debounce (review-r6-EJ)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetStreamTransitionTracker();
    db.channel.findUnique.mockResolvedValue({ id: "c1", channelName: "demo", isMonitored: true });
  });

  it("writes online conditionally and pushes when it is the first source", async () => {
    db.channel.updateMany.mockResolvedValue({ count: 1 });
    const startedAt = new Date();

    await service.handleStreamOnline("t1", { displayName: "Demo", startedAt });

    expect(db.channel.updateMany).toHaveBeenCalledWith({
      where: { id: "c1", isLive: false, isMonitored: true },
      // TH：開台清上一場殘留 title/game/viewer，避免假 0/舊值
      data: {
        isLive: true,
        currentStreamStartedAt: startedAt,
        currentTitle: null,
        currentGameName: null,
        currentViewerCount: null,
      },
    });
    expect(db.channel.update).not.toHaveBeenCalled();
    expect(broadcasts("stream.online")).toHaveLength(1);
    expect(broadcasts("stream.online")[0][1]).toEqual(expect.objectContaining({ notify: true }));
  });

  // 第 6 輪審查 EO：停用監控後殘留訂閱的 online 事件不可寫回 isLive=true
  it("ignores stream.online for an unmonitored channel (review-r6-EO)", async () => {
    db.channel.findUnique.mockResolvedValue({ id: "c1", channelName: "demo", isMonitored: false });

    await service.handleStreamOnline("t1", { displayName: "Demo", startedAt: new Date() });

    expect(db.channel.updateMany).not.toHaveBeenCalled();
    expect(db.channel.update).not.toHaveBeenCalled();
    expect(broadcasts("stream.online")).toHaveLength(0);
  });

  it("does not push when the channel is disabled between read and write (review-r6-EO)", async () => {
    // 條件含 isMonitored=true，讀取後才被停用時 count=0
    db.channel.updateMany.mockResolvedValue({ count: 0 });

    await service.handleStreamOnline("t1", { displayName: "Demo", startedAt: new Date() });

    expect(db.channel.updateMany.mock.calls[0][0].where).toEqual(
      expect.objectContaining({ isMonitored: true })
    );
    expect(broadcasts("stream.online")).toHaveLength(0);
  });

  it("skips a late EventSub online after Helix already applied it", async () => {
    // Helix 先寫入並推播開台
    markStreamOnlineTransition("c1");
    expect(shouldEmitStreamOnline("c1")).toBe(true);
    db.channel.updateMany.mockResolvedValue({ count: 0 });

    await service.handleStreamOnline("t1", { displayName: "Demo", startedAt: new Date() });

    expect(broadcasts("stream.online")).toHaveLength(0);
  });

  it("still debounces online when the write transitions but Helix pushed recently", async () => {
    // Helix 推過開台後又被 EventSub 前一輪下播寫回 false 的邊界：寫入成功但仍在防抖窗口
    expect(shouldEmitStreamOnline("c1")).toBe(true);
    db.channel.updateMany.mockResolvedValue({ count: 1 });

    await service.handleStreamOnline("t1", { displayName: "Demo", startedAt: new Date() });

    // 第 6 輪審查 EK：防抖只擋 toast；DB 已轉開台，仍以 notify:false 推狀態給前端
    expect(broadcasts("stream.online")).toHaveLength(1);
    expect(broadcasts("stream.online")[0][1]).toEqual(
      expect.objectContaining({ channelId: "c1", twitchChannelId: "t1", notify: false })
    );
  });

  it("writes offline conditionally, pushes and records the grace timestamp", async () => {
    db.channel.updateMany.mockResolvedValue({ count: 1 });

    await service.handleStreamOffline("t1");

    expect(db.channel.updateMany).toHaveBeenCalledWith({
      where: { id: "c1", isLive: true },
      data: { isLive: false, currentViewerCount: 0, currentStreamStartedAt: null },
    });
    expect(broadcasts("stream.offline")).toHaveLength(1);
    expect(getLastEventSubStreamOfflineAt("c1")).toEqual(expect.any(Number));
  });

  it("ignores a late EventSub offline after Helix: no push, no grace record", async () => {
    // Helix 先寫入並推播下播
    expect(shouldEmitStreamOffline("c1")).toBe(true);
    db.channel.updateMany.mockResolvedValue({ count: 0 });

    await service.handleStreamOffline("t1");

    expect(broadcasts("stream.offline")).toHaveLength(0);
    expect(getLastEventSubStreamOfflineAt("c1")).toBeUndefined();
  });

  // 第 6 輪審查 EU：停用頻道 offline 照常校正 isLive，但不推播、不記寬限時間
  it("corrects isLive silently for an unmonitored channel offline (review-r6-EU)", async () => {
    db.channel.findUnique.mockResolvedValue({ id: "c1", channelName: "demo", isMonitored: false });
    db.channel.updateMany.mockResolvedValue({ count: 1 });

    await service.handleStreamOffline("t1");

    expect(db.channel.updateMany).toHaveBeenCalledWith({
      where: { id: "c1", isLive: true },
      data: { isLive: false, currentViewerCount: 0, currentStreamStartedAt: null },
    });
    expect(broadcasts("stream.offline")).toHaveLength(0);
    expect(getLastEventSubStreamOfflineAt("c1")).toBeUndefined();
  });
});
