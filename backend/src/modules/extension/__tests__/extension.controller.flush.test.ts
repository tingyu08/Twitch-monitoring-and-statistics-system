/**
 * Tests for extension.controller.ts flush internals
 * Uses low cache limits via env vars to cover edge-case paths
 */

// Set env vars BEFORE module load
process.env.CHANNEL_ID_CACHE_MAX_SIZE = "3";
process.env.HEARTBEAT_DEDUP_MAX_CACHE_SIZE = "3";

jest.mock("../../../db/prisma", () => ({
  prisma: {
    channel: { findFirst: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
  },
}));

jest.mock("../../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    delete: jest.fn(),
    invalidateTag: jest.fn().mockResolvedValue(0),
  },
}));

jest.mock("../../../utils/jwt.utils", () => ({
  signExtensionToken: jest.fn(),
  verifyAccessToken: jest.fn(),
}));

jest.mock("../../../services/viewer-auth-snapshot.service", () => ({
  getViewerAuthSnapshotById: jest.fn(),
}));

jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (...args: unknown[]) => args,
    join: (arr: unknown[]) => arr,
  },
  PrismaClient: jest.fn(),
}));

// 第 6 輪審查 DJ G1：controller 也用 createHash（log 截短 hash），保留真實 crypto
jest.mock("crypto", () => ({
  ...jest.requireActual("crypto"),
  randomUUID: jest.fn(() => "test-uuid"),
}));

import { Response } from "express";
import type { ExtensionAuthRequest } from "../extension.middleware";
import { postHeartbeatHandler } from "../extension.controller";
import {
  evictChannelIdCache,
  flushHeartbeatBuffer,
  _resetHeartbeatStateForTesting,
} from "../heartbeat-ingest.service";
import { prisma } from "../../../db/prisma";

function makeRes(): Response {
  const res = { status: jest.fn(), json: jest.fn() } as unknown as Response;
  (res.status as jest.Mock).mockReturnValue(res);
  return res;
}

function makeReq(overrides: Partial<ExtensionAuthRequest> = {}): ExtensionAuthRequest {
  return { cookies: {}, body: {}, headers: {}, ...overrides } as ExtensionAuthRequest;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.resetAllMocks();
  _resetHeartbeatStateForTesting();
});

afterEach(() => {
  _resetHeartbeatStateForTesting();
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe("extension.controller flush – low cache limits", () => {
  it("triggers LRU eviction when channelIdCache exceeds max size (lines 52-57, 343)", async () => {
    // CHANNEL_ID_CACHE_MAX_SIZE = 3, fill cache to 4+ entries
    for (let i = 1; i <= 5; i++) {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValueOnce({ id: `ch-lru-${i}` });
      await postHeartbeatHandler(
        makeReq({
          extensionUser: { viewerId: `viewer-lru-${i}` },
          body: {
            channelName: `lruchannel${i}`,
            duration: 30 + i,
            timestamp: new Date(Date.now() - i * 60000).toISOString(),
          },
        }),
        makeRes()
      );
    }
    // Direct call to ensure the eviction function is fully covered
    evictChannelIdCache();
  });

  it("triggers dedup cache overflow eviction (lines 100-104)", async () => {
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "ch-dco" });

    // HEARTBEAT_DEDUP_MAX_CACHE_SIZE = 3, fill dedup cache to 4+
    for (let i = 1; i <= 5; i++) {
      await postHeartbeatHandler(
        makeReq({
          extensionUser: { viewerId: `viewer-dco-${i}` },
          body: {
            channelName: "dcochannel",
            duration: 30 + i,
            timestamp: new Date(Date.now() - i * 1000).toISOString(),
          },
        }),
        makeRes()
      );
    }
  });

  it("covers full flush transaction path by calling flushHeartbeatBuffer directly (lines 186-301)", async () => {
    const mockCacheManager = jest.requireMock("../../../utils/cache-manager").cacheManager;
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "ch-d1" });

    // Add a heartbeat to buffer
    const ts = new Date(Date.now() - 60_000).toISOString();
    await postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-d1" },
        body: { channelName: "directch1", duration: 30, timestamp: ts },
      }),
      makeRes()
    );

    // Mock dedup to return the heartbeat as accepted (queries run via tx.$queryRaw)
    const txMock = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn(async (...args: unknown[]) => {
        const sqlText = JSON.stringify(args[0]);
        if (sqlText.includes("INSERT INTO extension_heartbeat_dedups")) {
          return [{ dedupKey: `viewer-d1:ch-d1:${ts}:30` }];
        }
        // 第 1 輪審查 #8：flush 時的 viewer 資格查詢
        if (sqlText.includes("FROM viewers")) {
          return [{ id: "viewer-d1" }];
        }
        return [];
      }),
    };
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)
    );

    // Call flush directly – no timer dependency!
    await flushHeartbeatBuffer();

    expect(prisma.$transaction).toHaveBeenCalled();
    expect(mockCacheManager.invalidateTag).toHaveBeenCalledWith("viewer:viewer-d1");
  });

  it("covers accepted.length === 0 early return (lines 198-203)", async () => {
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "ch-d2" });

    const ts = new Date(Date.now() - 120_000).toISOString();
    await postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-d2" },
        body: { channelName: "directch2", duration: 30, timestamp: ts },
      }),
      makeRes()
    );

    // All heartbeats deduped: dedup INSERT returns nothing, so no stats are written.
    // The dedup INSERT now runs inside the transaction, so $transaction IS called.
    const txMock = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn(async (...args: unknown[]) => {
        const sqlText = JSON.stringify(args[0]);
        // 第 1 輪審查 #8：flush 時的 viewer 資格查詢
        if (sqlText.includes("FROM viewers")) {
          return [{ id: "viewer-d2" }];
        }
        return [];
      }),
    };
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)
    );

    await flushHeartbeatBuffer();

    expect(txMock.$queryRaw).toHaveBeenCalled();
    expect(prisma.$transaction).toHaveBeenCalled();
    // daily/lifetime 寫入絕對不能發生（只有 advisory lock 的 $executeRaw 呼叫）
    const executedSql = (txMock.$executeRaw as jest.Mock).mock.calls.map((call) =>
      JSON.stringify(call[0])
    );
    expect(executedSql.some((sql) => sql.includes("viewer_channel_daily_stats"))).toBe(false);
    expect(executedSql.some((sql) => sql.includes("viewer_channel_lifetime_stats"))).toBe(false);
  });

  it("covers same-day aggregation merge (lines 214-216)", async () => {
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "ch-d3" });

    // Two heartbeats for same viewer+channel on same day
    const tsA = new Date(Date.now() - 180_000).toISOString();
    const tsB = new Date(Date.now() - 120_000).toISOString();
    await postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-d3" },
        body: { channelName: "directch3", duration: 30, timestamp: tsA },
      }),
      makeRes()
    );
    await postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-d3" },
        body: { channelName: "directch3", duration: 45, timestamp: tsB },
      }),
      makeRes()
    );

    const txMock = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn(async (...args: unknown[]) => {
        const sqlText = JSON.stringify(args[0]);
        if (sqlText.includes("INSERT INTO extension_heartbeat_dedups")) {
          return [
            { dedupKey: `viewer-d3:ch-d3:${tsA}:30` },
            { dedupKey: `viewer-d3:ch-d3:${tsB}:45` },
          ];
        }
        // 第 1 輪審查 #8：flush 時的 viewer 資格查詢
        if (sqlText.includes("FROM viewers")) {
          return [{ id: "viewer-d3" }];
        }
        return [];
      }),
    };
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)
    );

    await flushHeartbeatBuffer();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it("aggregates same-pair two-date lifetime minutes by floor difference (review-r5-AK)", async () => {
    jest.setSystemTime(new Date("2026-12-12T00:10:00.000Z"));
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "ch-ak" });
    const tsA = "2026-12-11T23:59:00.000Z";
    const tsB = "2026-12-12T00:01:00.000Z";
    await postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-ak" },
        body: { channelName: "akchannel", duration: 90, timestamp: tsA },
      }),
      makeRes()
    );
    await postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-ak" },
        body: { channelName: "akchannel", duration: 60, timestamp: tsB },
      }),
      makeRes()
    );

    const txMock = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn(async (...args: unknown[]) => {
        const sqlText = JSON.stringify(args[0]);
        if (sqlText.includes("INSERT INTO extension_heartbeat_dedups")) {
          return [
            { dedupKey: `viewer-ak:ch-ak:${tsA}:90` },
            { dedupKey: `viewer-ak:ch-ak:${tsB}:60` },
          ];
        }
        if (sqlText.includes("FROM viewers")) {
          return [{ id: "viewer-ak" }];
        }
        if (sqlText.includes("oldWatchSeconds")) {
          return [
            {
              viewerId: "viewer-ak",
              channelId: "ch-ak",
              date: new Date("2026-12-11T00:00:00.000Z"),
              oldWatchSeconds: 0,
              newWatchSeconds: 90,
            },
            {
              viewerId: "viewer-ak",
              channelId: "ch-ak",
              date: new Date("2026-12-12T00:00:00.000Z"),
              oldWatchSeconds: 50,
              newWatchSeconds: 110,
            },
          ];
        }
        return [];
      }),
    };
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)
    );

    await flushHeartbeatBuffer();

    const lifetimeCall = (txMock.$executeRaw as jest.Mock).mock.calls
      .map((call) => JSON.stringify(call[0]))
      .find((sql) => sql.includes("viewer_channel_lifetime_stats"));
    expect(lifetimeCall).toBeDefined();
    // floor(90/60)-floor(0/60) + floor(110/60)-floor(50/60) = 1 + 1 = 2,
    // and the pair appears once (aggregated before ON CONFLICT upsert).
    expect(lifetimeCall).toContain(",2]");
    expect(lifetimeCall!.split("viewer-ak").length - 1).toBe(1);
    // 第 6 輪審查 DX：聊天先建列（firstWatchedAt NULL）後，heartbeat 衝突更新要補上
    const lifetimeSql = (txMock.$executeRaw as jest.Mock).mock.calls
      .map((call) => {
        const first = call[0] as string[] | { strings: string[] };
        return (Array.isArray(first) ? first : first.strings).join("?");
      })
      .find((sql) => sql.includes("viewer_channel_lifetime_stats"))!
      .replace(/\s+/g, " ");
    expect(lifetimeSql).toContain(
      '"firstWatchedAt" = COALESCE( viewer_channel_lifetime_stats."firstWatchedAt", ' +
        'excluded."firstWatchedAt" )'
    );
  });

  // 第 6 輪審查 WT：並行防護靠 heartbeatFlushPromise（舊 isHeartbeatFlushing
  // 旗標 r5-AH 起已無人讀、WT 移除）。flush 進行中再呼叫必須回傳同一個
  // promise 且不重跑 transaction；buffer 需有新心跳，否則空 buffer 早退
  // 會讓刪掉 guard 也測不出來。
  it("concurrent flush returns the in-flight promise without re-running transaction (WT)", async () => {
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "ch-conc" });
    await postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-conc" },
        body: {
          channelName: "concchannel",
          duration: 30,
          timestamp: new Date(Date.now() - 60_000).toISOString(),
        },
      }),
      makeRes()
    );

    let resolveTx!: (value: unknown[]) => void;
    (prisma.$transaction as jest.Mock).mockImplementation(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolveTx = resolve;
        })
    );

    const first = flushHeartbeatBuffer();
    // flush 進行中再進一筆心跳，確保第二次呼叫不是空 buffer 早退
    await postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-conc" },
        body: {
          channelName: "concchannel",
          duration: 30,
          timestamp: new Date(Date.now() - 30_000).toISOString(),
        },
      }),
      makeRes()
    );
    const second = flushHeartbeatBuffer();

    expect(second).toBe(first);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);

    resolveTx([]);
    await first;
  });

  it("covers empty-buffer early return (line 154)", async () => {
    // Buffer is empty – flushHeartbeatBuffer returns immediately
    await flushHeartbeatBuffer();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it("covers acceptedHeartbeats.length === 0 post-transaction (lines 290-291)", async () => {
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "ch-d4" });
    const ts = new Date(Date.now() - 60_000).toISOString();
    await postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-d4" },
        body: { channelName: "directch4", duration: 30, timestamp: ts },
      }),
      makeRes()
    );

    // Transaction returns empty array (e.g. all rows filtered)
    (prisma.$transaction as jest.Mock).mockResolvedValue([]);

    await flushHeartbeatBuffer();
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it("covers flush error path and timer error callback (line 145)", async () => {
    const mockLogger = jest.requireMock("../../../utils/logger").logger;
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "ch-d5" });

    const ts = new Date(Date.now() - 60_000).toISOString();
    await postHeartbeatHandler(
      makeReq({
        extensionUser: { viewerId: "viewer-d5" },
        body: { channelName: "directch5", duration: 30, timestamp: ts },
      }),
      makeRes()
    );

    (prisma.$transaction as jest.Mock).mockRejectedValue(new Error("tx-crash"));

    // Direct call – exercises the error/catch/finally path
    await flushHeartbeatBuffer();
    expect(mockLogger.error).toHaveBeenCalledWith(
      "EXTENSION",
      "Flush heartbeat buffer failed",
      expect.any(Error)
    );

    // The finally block should have scheduled a retry.
    // Now let the retry timer fire with another error to cover line 145 (warn in catch)
    jest.clearAllMocks();
    (prisma.$transaction as jest.Mock).mockRejectedValue(new Error("tx-crash-retry"));

    // Advance timer to fire the retry
    await jest.advanceTimersByTimeAsync(120000);

    // Either the direct flushHeartbeatBuffer error or the timer callback warn
    expect(
      mockLogger.error.mock.calls.length + mockLogger.warn.mock.calls.length
    ).toBeGreaterThanOrEqual(1);
  });

  it("covers buffer hit dedup (lines 447-449)", async () => {
    (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "ch-bufhit2" });

    const payload = {
      channelName: "bufhit2channel",
      duration: 30,
      timestamp: new Date(Date.now() - 60_000).toISOString(),
    };

    // First call – goes into buffer
    await postHeartbeatHandler(
      makeReq({ extensionUser: { viewerId: "viewer-bufhit2" }, body: payload }),
      makeRes()
    );

    // Expire dedup cache so isDuplicateHeartbeat won't catch second call
    jest.advanceTimersByTime(6 * 60 * 1000);

    // Second call – dedup cache expired, but heartbeatKey still in buffer → buffer hit
    const res2 = makeRes();
    await postHeartbeatHandler(
      makeReq({ extensionUser: { viewerId: "viewer-bufhit2" }, body: payload }),
      res2
    );
    expect(res2.json as jest.Mock).toHaveBeenCalledWith({ success: true, deduped: true });
  });
});
