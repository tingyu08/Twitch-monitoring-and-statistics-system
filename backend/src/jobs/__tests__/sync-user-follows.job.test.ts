import { prisma } from "../../db/prisma";
import { twurpleHelixService } from "../../services/twitch-helix.service";
import { SyncUserFollowsJob } from "../sync-user-follows.job";
import { triggerFollowSyncForUser } from "../../services/follow-sync.service";
import {
  __followSyncMaintenanceTestables,
  flushPendingFollowSyncMaintenance,
} from "../../services/summary-refresh-queue.service";
import { shouldSkipForCircuitBreaker } from "../../utils/job-circuit-breaker";
import { twurpleEventSubService } from "../../services/twurple-eventsub.service";
import { cacheManager } from "../../utils/cache-manager";
import { logger } from "../../utils/logger";
import { CacheTags } from "../../constants";

jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn() })) },
}));

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../db/prisma", () => ({
  prisma: {
    viewer: { findUnique: jest.fn() },
    twitchToken: { findMany: jest.fn() },
    channel: {
      findMany: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      count: jest.fn(),
    },
    userFollow: { findMany: jest.fn(), deleteMany: jest.fn() },
    streamer: { findMany: jest.fn() },
    $executeRaw: jest.fn(),
    $transaction: jest.fn(async (cb: (tx: Record<string, unknown>) => Promise<unknown>) =>
      cb({
        $executeRaw: jest.fn().mockResolvedValue(1),
        // 資格檢查 FOR SHARE 預設合格
        $queryRaw: jest.fn().mockResolvedValue([{ id: "eligible" }]),
        streamer: { findMany: jest.fn().mockResolvedValue([]) },
        channel: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
      })
    ),
  },
}));
jest.mock("../../services/twitch-helix.service", () => ({
  twurpleHelixService: {
    getFollowedChannels: jest.fn().mockResolvedValue({ items: [], status: "complete" }),
    getUsersByIds: jest.fn().mockResolvedValue([]),
  },
}));
jest.mock("../../services/twurple-eventsub.service", () => ({
  twurpleEventSubService: { reconcileSubscriptions: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock("../../utils/crypto.utils", () => ({ decryptToken: jest.fn((v: string) => v) }));
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { delete: jest.fn(), invalidateTag: jest.fn().mockResolvedValue(1) },
}));
jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn: () => unknown) => fn()),
}));
jest.mock("../../utils/redis-client", () => ({
  isRedisEnabled: jest.fn().mockReturnValue(false),
  redisGetJsonRaw: jest.fn(),
  redisMergeFollowSyncState: jest.fn().mockResolvedValue(null),
}));
jest.mock("../../services/viewer-summary-refresh.service", () => ({
  refreshViewerChannelSummaryForViewer: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../utils/job-circuit-breaker", () => ({
  shouldSkipForCircuitBreaker: jest.fn().mockReturnValue(false),
  recordJobSuccess: jest.fn(),
  recordJobFailure: jest.fn(),
}));

// triggerFollowSyncForUser 會排 summary/live-status debounce
// timer 並持久化待刷新狀態；未 mock fs/esm-import 又未 flush 時，timer 在測試
// 環境拆掉後才觸發 import p-limit（teardown 警告），且狀態寫進真實
// backend/tmp、下次跑測試再讀回來造成跨次污染。
jest.mock("fs/promises", () => ({
  readFile: jest.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
  writeFile: jest.fn().mockResolvedValue(undefined),
  rename: jest.fn().mockResolvedValue(undefined),
  mkdir: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../utils/esm-import", () => ({
  importPLimit: jest.fn(async () => ({
    default: () => (fn: () => Promise<unknown>) => fn(),
  })),
}));

describe("SyncUserFollowsJob resilience", () => {
  afterAll(async () => {
    // 清掉 trigger 排的 debounce timer，避免環境拆掉後才觸發
    await flushPendingFollowSyncMaintenance();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);
    (prisma.viewer.findUnique as jest.Mock).mockResolvedValue({
      twitchUserId: "twitch-viewer-1",
      collectionPaused: false,
      consentedAt: new Date("2026-01-01T00:00:00.000Z"),
      consentVersion: 2,
    });
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.streamer.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
    (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
      items: [],
      status: "complete",
    });
  });

  it("returns zero result when circuit breaker is active", async () => {
    const job = new SyncUserFollowsJob();
    (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(true);

    const result = await job.execute();

    expect(result).toEqual({
      usersProcessed: 0,
      channelsCreated: 0,
      followsCreated: 0,
      followsRemoved: 0,
      channelsDeactivated: 0,
      usersFailed: 0,
      usersTruncated: 0,
      totalMonitoredChannels: 0,
      executionTimeMs: 0,
    });
  });

  it("soft-fails and returns result object when critical DB read throws", async () => {
    const job = new SyncUserFollowsJob();
    (
      job as unknown as { getUsersWithFollowScope: () => Promise<unknown> }
    ).getUsersWithFollowScope = jest.fn().mockRejectedValue(new Error("db timeout"));

    const result = await job.execute();

    expect(result.usersFailed).toBeGreaterThan(0);
    expect(result.executionTimeMs).toBeGreaterThanOrEqual(0);
  });

  it("chunks large follow lookups and flushes follow upserts incrementally on login sync", async () => {
    const follows = Array.from({ length: 450 }, (_, i) => ({
      broadcasterId: `b${i}`,
      broadcasterLogin: `login${i}`,
      broadcasterName: `Login ${i}`,
      followedAt: new Date("2026-03-11T00:00:00.000Z"),
    }));

    (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
      items: follows,
      status: "complete",
    });
    (prisma.channel.findMany as jest.Mock).mockImplementation(
      ({ where }: { where: { twitchChannelId: { in: string[] } } }) =>
        Promise.resolve(
          where.twitchChannelId.in.map((id) => ({
            id: `channel-${id}`,
            twitchChannelId: id,
            isMonitored: true,
            streamerId: `streamer-${id}`,
          }))
        )
    );

    await triggerFollowSyncForUser("viewer-1", "access-token");

    expect(prisma.channel.findMany).toHaveBeenCalledTimes(3);
    expect(prisma.streamer.findMany).toHaveBeenCalledTimes(3);
    // flush 改每批一個 tx（內含資格檢查 + INSERT）；
    // 刪除/排刷新前再驗一次資格，多一個 tx
    expect(prisma.$transaction).toHaveBeenCalledTimes(6);
  });

  it("skips deletion on login sync when the follow list is incomplete", async () => {
    (prisma.userFollow.findMany as jest.Mock).mockResolvedValue([
      {
        id: "uf1",
        userId: "viewer-1",
        channel: { twitchChannelId: "old-channel" },
      },
    ]);
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    (prisma.streamer.findMany as jest.Mock).mockResolvedValue([]);
    (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
      items: [
        {
          broadcasterId: "b1",
          broadcasterLogin: "login1",
          broadcasterName: "Login 1",
          followedAt: new Date("2026-03-11T00:00:00.000Z"),
        },
      ],
      status: "error",
    });

    await triggerFollowSyncForUser("viewer-1", "access-token");

    // 清單不完整：既有追蹤絕對不能刪
    expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
  });
  // 觀眾清單也列看過或留言過的頻道：只看追蹤就停用，退追但仍在看的
  // 頻道會一直顯示離線。刪帳頻道（無 streamerId）則無人追蹤就要停用
  const unlistedChannelWhere = {
    source: "external",
    isMonitored: true,
    userFollows: { none: {} },
    OR: [{ streamerId: null }, { viewerLifetimeStats: { none: {} } }],
  };

  it("orphan cleanup rechecks follows and viewing records in updateMany where clause", async () => {
    const job = new SyncUserFollowsJob();
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([{ id: "ch-orphan" }]);
    const tx = {
      channel: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $executeRaw: jest.fn(),
    };
    (prisma.$transaction as jest.Mock).mockImplementationOnce(
      async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)
    );

    const result = await job["cleanupUnfollowedChannels"]();

    expect(result).toBe(0);
    expect(prisma.channel.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: unlistedChannelWhere })
    );
    expect(tx.channel.updateMany).toHaveBeenCalledWith({
      where: { ...unlistedChannelWhere, id: { in: ["ch-orphan"] } },
      data: {
        isMonitored: false,
        isLive: false,
        currentViewerCount: 0,
        currentStreamStartedAt: null,
        lastLiveCheckAt: null,
      },
    });
    // 沒有真的停用任何頻道 → 不關 session
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    await new Promise((resolve) => setImmediate(resolve));
    expect(twurpleEventSubService.reconcileSubscriptions).not.toHaveBeenCalled();
  });

  it("orphan cleanup resets live state and closes open sessions", async () => {
    const job = new SyncUserFollowsJob();
    (prisma.channel.findMany as jest.Mock).mockResolvedValueOnce([
      { id: "ch-live", streamerId: "s-live" },
    ]);
    const tx = {
      channel: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      // bulk 關場次走 $queryRaw RETURNING，待辦入列走 $executeRaw
      $queryRaw: jest.fn().mockResolvedValue([{ id: "sess-1" }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
    };
    (prisma.$transaction as jest.Mock).mockImplementationOnce(
      async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)
    );

    const result = await job["cleanupUnfollowedChannels"]();

    expect(result).toBe(1);
    expect(tx.channel.updateMany.mock.calls[0][0].data).toEqual({
      isMonitored: false,
      isLive: false,
      currentViewerCount: 0,
      currentStreamStartedAt: null,
      lastLiveCheckAt: null,
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const sql = tx.$queryRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    const text = sql.strings.join("?");
    expect(text).toContain("UPDATE stream_sessions");
    expect(text).toContain('"endedAt" IS NULL');
    expect(text).toContain('"isMonitored" = false');
    expect(text).toContain("RETURNING s.id");
    // 上限版 SQL 帶 SESSION_END_CAP_MS 參數
    expect(sql.values).toEqual([1800000, "ch-live"]);
    // 實際關閉的場次同交易排 watch-time 重算待辦
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const enqueueSql = tx.$executeRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    expect(enqueueSql.strings.join("?")).toContain("INSERT INTO watch_time_recalc_queue");
    expect(enqueueSql.values).toContain("sess-1");
    // 停用後立即對帳 EventSub，取消殘留訂閱（fire-and-forget，輪詢等待）
    const reconcile = twurpleEventSubService.reconcileSubscriptions as jest.Mock;
    for (let i = 0; i < 100 && reconcile.mock.calls.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(twurpleEventSubService.reconcileSubscriptions).toHaveBeenCalledTimes(1);
    // 停用後失效追蹤列表與頻道/streamer 快取
    expect(cacheManager.invalidateTag).toHaveBeenCalledWith(CacheTags.VIEWER_CHANNELS);
    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("channel:ch-live");
    expect(cacheManager.invalidateTag).toHaveBeenCalledWith("streamer:s-live");
  });

  // 停用後才有人觀看的頻道沒有人追蹤，追蹤同步不會恢復，每輪都要補
  it.each([
    ["logs the count when channels were resumed", 2, 1],
    ["stays quiet when nothing was resumed", 0, 0],
  ])("resumes disabled channels still listed for viewers and %s", async (_label, count, logs) => {
    const job = new SyncUserFollowsJob();
    (prisma.channel.updateMany as jest.Mock).mockResolvedValueOnce({ count });

    await job["resumeListedChannels"]();

    expect(prisma.channel.updateMany).toHaveBeenCalledWith({
      where: {
        source: "external",
        isMonitored: false,
        streamerId: { not: null },
        viewerLifetimeStats: { some: {} },
      },
      data: {
        isMonitored: true,
        isLive: false,
        currentViewerCount: 0,
        currentStreamStartedAt: null,
        lastLiveCheckAt: null,
      },
    });
    expect(logger.info).toHaveBeenCalledTimes(logs);
  });

  // 重新啟用時一併清掉直播快取，首查才不會把殘留 isLive=true 當下播
  it("re-enabling a disabled channel resets its live cache", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      { id: "ch-1", twitchChannelId: "b1", isMonitored: false, streamerId: "s1" },
    ]);
    (prisma.streamer.findMany as jest.Mock).mockResolvedValue([
      { id: "s1", twitchUserId: "b1", avatarUrl: "" },
    ]);
    (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
      items: [
        {
          broadcasterId: "b1",
          broadcasterLogin: "login1",
          broadcasterName: "Login 1",
          followedAt: new Date("2026-03-11T00:00:00.000Z"),
        },
      ],
      status: "complete",
    });
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([{ id: "viewer-1" }]),
      streamer: { findMany: jest.fn().mockResolvedValue([]) },
      channel: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
    };
    (prisma.$transaction as jest.Mock).mockImplementationOnce(
      async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)
    );

    await triggerFollowSyncForUser("viewer-1", "access-token");

    expect(tx.channel.updateMany).toHaveBeenCalledWith({
      // 只重設真的停用中的列
      where: {
        id: { in: ["ch-1"] },
        isMonitored: false,
        twitchChannelId: { not: { startsWith: "DELETED_CHANNEL_" } },
      },
      data: {
        isMonitored: true,
        lastLiveCheckAt: null,
        isLive: false,
        currentViewerCount: 0,
        currentStreamStartedAt: null,
      },
    });
  });

  // viewer 已刪帳/匿名化時，登入觸發同步不可寫入 user_follows
  it("skips follow writes when the viewer is anonymized", async () => {
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([
      { id: "ch-1", twitchChannelId: "b1", isMonitored: true, streamerId: "s1" },
    ]);
    (prisma.streamer.findMany as jest.Mock).mockResolvedValue([
      { id: "s1", twitchUserId: "b1", avatarUrl: "" },
    ]);
    (twurpleHelixService.getFollowedChannels as jest.Mock).mockResolvedValue({
      items: [
        {
          broadcasterId: "b1",
          broadcasterLogin: "login1",
          broadcasterName: "Login 1",
          followedAt: new Date("2026-03-11T00:00:00.000Z"),
        },
      ],
      status: "complete",
    });
    // 資格檢查查不到合格 viewer（已匿名化）
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([]),
      streamer: { findMany: jest.fn().mockResolvedValue([]) },
      channel: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
    };
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)
    );

    __followSyncMaintenanceTestables.pendingSummaryRefreshViewerIds.clear();
    await triggerFollowSyncForUser("viewer-1", "access-token");

    // 匿名化不排摘要刷新
    expect(__followSyncMaintenanceTestables.pendingSummaryRefreshViewerIds.has("viewer-1")).toBe(
      false
    );
    expect(prisma.userFollow.deleteMany).not.toHaveBeenCalled();
    const insertCalls = tx.$executeRaw.mock.calls.filter(([sql]: [{ strings: string[] }]) =>
      sql.strings.join("?").includes("INSERT INTO user_follows")
    );
    expect(insertCalls).toHaveLength(0);
    const lockSql = tx.$queryRaw.mock.calls[0][0] as { strings: string[] };
    expect(lockSql.strings.join("?")).toContain("FOR SHARE");
  });

  // 登入一律 force 摘要刷新，追蹤沒變也排
  it("queues summary refresh on login even when follows are unchanged (force)", async () => {
    // 前一測試把 $transaction mock 改成匿名化（$queryRaw 回 []），clearAllMocks
    // 不還原 implementation，這裡重置回合格版
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: Record<string, unknown>) => Promise<unknown>) =>
        cb({
          $executeRaw: jest.fn().mockResolvedValue(1),
          $queryRaw: jest.fn().mockResolvedValue([{ id: "eligible" }]),
          streamer: { findMany: jest.fn().mockResolvedValue([]) },
          channel: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
        })
    );
    __followSyncMaintenanceTestables.pendingSummaryRefreshViewerIds.clear();
    (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
    await triggerFollowSyncForUser("viewer-1", "access-token");
    expect(__followSyncMaintenanceTestables.pendingSummaryRefreshViewerIds.has("viewer-1")).toBe(
      true
    );
    __followSyncMaintenanceTestables.pendingSummaryRefreshViewerIds.clear();
  });

  describe("cron force summary refresh (WI/VY)", () => {
    function mockOneStreamerUser() {
      (prisma.twitchToken.findMany as jest.Mock).mockImplementation(
        ({ where }: { where: { ownerType: string } }) =>
          Promise.resolve(
            where.ownerType === "streamer"
              ? [
                  {
                    id: "token-1",
                    accessToken: "a",
                    refreshToken: "r",
                    expiresAt: null,
                    streamerId: "streamer-1",
                    viewerId: null,
                    streamer: { twitchUserId: "twitch-streamer-1" },
                    viewer: null,
                  },
                ]
              : []
          )
      );
      (prisma.channel.findMany as jest.Mock).mockResolvedValue([]);
      (prisma.channel.count as jest.Mock).mockResolvedValue(0);
    }

    it("forces on first round, not second, again after 23.5h", async () => {
      const job = new SyncUserFollowsJob();
      mockOneStreamerUser();
      const pending = __followSyncMaintenanceTestables.pendingSummaryRefreshViewerIds;

      pending.clear();
      await job.execute();
      expect(pending.has("streamer-1")).toBe(true);

      pending.clear();
      await job.execute();
      expect(pending.has("streamer-1")).toBe(false);

      const realNow = Date.now();
      const nowSpy = jest.spyOn(Date, "now").mockReturnValue(realNow + 24 * 60 * 60 * 1000);
      try {
        await job.execute();
        expect(pending.has("streamer-1")).toBe(true);
      } finally {
        nowSpy.mockRestore();
        pending.clear();
      }
    });

    it("user-list read failure and circuit breaker do not consume the force", async () => {
      const job = new SyncUserFollowsJob();
      const pending = __followSyncMaintenanceTestables.pendingSummaryRefreshViewerIds;
      pending.clear();

      (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(true);
      await job.execute();
      (shouldSkipForCircuitBreaker as jest.Mock).mockReturnValue(false);

      (prisma.twitchToken.findMany as jest.Mock).mockRejectedValueOnce(new Error("db down"));
      const failed = await job.execute();
      expect(failed.usersFailed).toBeGreaterThan(0);
      expect(pending.has("streamer-1")).toBe(false);

      mockOneStreamerUser();
      await job.execute();
      expect(pending.has("streamer-1")).toBe(true);
      pending.clear();
    });
  });
});
