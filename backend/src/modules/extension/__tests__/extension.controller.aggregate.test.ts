/**
 * WC（QUA-1 拆 flushEntries）：純函式階段 aggregateCountableHeartbeats /
 * buildLifetimeIncrements 的單元測試。DB 階段由既有 flush/stage-e/pg 測試護航。
 */

jest.mock("../../../db/prisma", () => ({
  prisma: { channel: { findFirst: jest.fn() }, $queryRaw: jest.fn(), $transaction: jest.fn() },
}));

jest.mock("../../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: { delete: jest.fn(), invalidateTag: jest.fn().mockResolvedValue(0) },
}));

jest.mock("../../../utils/jwt.utils", () => ({
  signExtensionToken: jest.fn(),
  verifyAccessToken: jest.fn(),
  EXTENSION_TOKEN_EXPIRES_IN_SECONDS: 3600,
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

import {
  aggregateCountableHeartbeats,
  buildLifetimeIncrements,
  type PendingHeartbeat,
} from "../heartbeat-ingest.service";

const T0 = new Date("2026-12-25T00:00:00.000Z");

function pending(overrides: Partial<PendingHeartbeat>): PendingHeartbeat {
  return {
    dedupKey: "k1",
    viewerId: "v1",
    channelId: "c1",
    heartbeatTimestamp: T0,
    date: new Date("2026-12-25T00:00:00.000Z"),
    watchSeconds: 60,
    lastWatchedAt: new Date(T0.getTime() + 60_000),
    receivedAt: T0,
    ...overrides,
  };
}

describe("aggregateCountableHeartbeats", () => {
  it("trims overlap with existing intervals and merges same viewer/channel/day", () => {
    const a = pending({ dedupKey: "a" });
    const b = pending({
      dedupKey: "b",
      heartbeatTimestamp: new Date(T0.getTime() + 60_000),
      lastWatchedAt: new Date(T0.getTime() + 120_000),
    });
    const result = aggregateCountableHeartbeats(
      [b, a], // 亂序輸入，內部依 heartbeatTimestamp 排序計算聯集
      new Set(["a", "b"]),
      [
        {
          viewerId: "v1",
          channelId: "c1",
          heartbeatTimestamp: T0,
          durationSeconds: 30, // 與 a 重疊 30 秒
        },
      ]
    );
    expect(result).toHaveLength(1);
    expect(result[0].watchSeconds).toBe(30 + 60);
    expect(result[0].lastWatchedAt).toEqual(new Date(T0.getTime() + 120_000));
  });

  it("excludes unaccepted dedup keys and fully overlapped segments", () => {
    const accepted = pending({ dedupKey: "a" });
    const duplicate = pending({ dedupKey: "dup", viewerId: "v2" });
    const result = aggregateCountableHeartbeats([accepted, duplicate], new Set(["a"]), [
      {
        viewerId: "v1",
        channelId: "c1",
        heartbeatTimestamp: T0,
        durationSeconds: 60, // 完全覆蓋 a
      },
    ]);
    expect(result).toEqual([]);
  });

  it("does not mutate frozen inputs (failed batches are requeued as-is)", () => {
    const a = Object.freeze(pending({ dedupKey: "a" }));
    const b = Object.freeze(
      pending({ dedupKey: "b", heartbeatTimestamp: new Date(T0.getTime() + 60_000) })
    );
    const input = Object.freeze([a, b]);
    const result = aggregateCountableHeartbeats([...input], new Set(["a", "b"]), []);
    expect(result[0].watchSeconds).toBe(120);
    expect(a.watchSeconds).toBe(60);
    expect(b.watchSeconds).toBe(60);
  });

  it("sorts by viewer, channel, then date (daily-cap deduction order)", () => {
    const rows = [
      pending({ dedupKey: "1", viewerId: "v2" }),
      pending({ dedupKey: "2", viewerId: "v1", channelId: "c2" }),
      pending({ dedupKey: "3", viewerId: "v1", channelId: "c1" }),
    ];
    const result = aggregateCountableHeartbeats(rows, new Set(["1", "2", "3"]), []);
    expect(result.map((r) => `${r.viewerId}:${r.channelId}`)).toEqual(["v1:c1", "v1:c2", "v2:c1"]);
  });
});

describe("buildLifetimeIncrements", () => {
  it("uses floor difference of daily totals, not per-batch rounding", () => {
    const clamped = [pending({ watchSeconds: 80 })];
    const { lifetimeIncrements, negativePairs } = buildLifetimeIncrements(clamped, [
      {
        viewerId: "v1",
        channelId: "c1",
        date: clamped[0].date,
        oldWatchSeconds: 50,
        newWatchSeconds: 130,
      },
    ]);
    // floor(130/60) - floor(50/60) = 2 - 0
    expect(lifetimeIncrements).toEqual([
      expect.objectContaining({ viewerId: "v1", channelId: "c1", watchMinutes: 2 }),
    ]);
    expect(negativePairs.size).toBe(0);
  });

  it("clamps negative deltas to zero and reports the pair for reconciliation", () => {
    const clamped = [pending({ watchSeconds: 50 })];
    const { lifetimeIncrements, negativePairs } = buildLifetimeIncrements(clamped, [
      {
        viewerId: "v1",
        channelId: "c1",
        date: clamped[0].date,
        oldWatchSeconds: 130,
        newWatchSeconds: 50,
      },
    ]);
    expect(lifetimeIncrements[0].watchMinutes).toBe(0);
    expect(negativePairs).toEqual(new Set(["v1:c1"]));
  });

  it("aggregates same pair across two dates and falls back when delta is missing", () => {
    const day1 = pending({ dedupKey: "a", watchSeconds: 120 });
    const day2 = pending({
      dedupKey: "b",
      watchSeconds: 60,
      date: new Date("2026-12-26T00:00:00.000Z"),
      lastWatchedAt: new Date(T0.getTime() + 3_600_000),
    });
    const { lifetimeIncrements } = buildLifetimeIncrements([day1, day2], []);
    expect(lifetimeIncrements).toHaveLength(1);
    expect(lifetimeIncrements[0].watchMinutes).toBe(3);
    expect(lifetimeIncrements[0].lastWatchedAt).toEqual(day2.lastWatchedAt);
  });
});
