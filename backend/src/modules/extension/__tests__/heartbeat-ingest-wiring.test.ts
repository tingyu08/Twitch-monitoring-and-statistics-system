/**
 * ADX 拆分接線/缺口測試：channelId 快取容量淘汰、stopAccepting 清除
 * 已排程 flush timer、drain 等待進行中 flush（完成與逾時）。
 * CHANNEL_ID_CACHE_MAX_SIZE 在模組載入時凍結，須先設 env 再 require。
 */

process.env.CHANNEL_ID_CACHE_MAX_SIZE = "3";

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

jest.mock("@prisma/client", () => ({
  Prisma: {
    sql: (...args: unknown[]) => args,
    join: (arr: unknown[]) => arr,
  },
  PrismaClient: jest.fn(),
}));

import { prisma } from "../../../db/prisma";

const service =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../heartbeat-ingest.service") as typeof import("../heartbeat-ingest.service");
const {
  ingestHeartbeat,
  flushHeartbeatBuffer,
  stopAcceptingHeartbeats,
  drainHeartbeatsForShutdown,
  _resetHeartbeatStateForTesting,
} = service;

const findFirst = prisma.channel.findFirst as jest.Mock;
const transaction = prisma.$transaction as jest.Mock;
const NOW = new Date("2026-12-26T00:00:00.000Z");

async function ingest(viewerId: string, channelName: string, offsetSec: number) {
  return ingestHeartbeat(viewerId, false, {
    channelName,
    duration: 30,
    timestamp: new Date(NOW.getTime() - offsetSec * 1000).toISOString(),
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  jest.resetAllMocks();
  _resetHeartbeatStateForTesting();
  findFirst.mockImplementation(async ({ where }: { where: { channelName: string } }) => ({
    id: `ch-${where.channelName}`,
  }));
});

afterEach(() => {
  _resetHeartbeatStateForTesting();
  jest.useRealTimers();
});

describe("heartbeat ingest wiring (ADX)", () => {
  it("evicts the oldest channelId cache entry at capacity", async () => {
    await ingest("v1", "alpha", 40);
    await ingest("v1", "beta", 50);
    await ingest("v1", "gamma", 60);
    expect(findFirst).toHaveBeenCalledTimes(3);

    // 快取命中不查 DB
    await ingest("v1", "alpha", 70);
    expect(findFirst).toHaveBeenCalledTimes(3);

    // 第四個頻道使快取達上限，淘汰最舊的 alpha
    await ingest("v1", "delta", 80);
    expect(findFirst).toHaveBeenCalledTimes(4);
    await ingest("v1", "alpha", 90);
    expect(findFirst).toHaveBeenCalledTimes(5);
    // alpha 回鍋時淘汰次舊的 beta；gamma 仍在快取
    await ingest("v1", "gamma", 100);
    expect(findFirst).toHaveBeenCalledTimes(5);
    await ingest("v1", "beta", 110);
    expect(findFirst).toHaveBeenCalledTimes(6);
  });

  it("stopAcceptingHeartbeats clears the scheduled flush timer", async () => {
    await ingest("v1", "alpha", 40);
    stopAcceptingHeartbeats();
    await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(transaction).not.toHaveBeenCalled();
    expect(await ingest("v1", "alpha", 50)).toEqual({ kind: "shutting-down" });
  });

  it("drain waits for an in-flight flush and reports dropped 0", async () => {
    await ingest("v1", "alpha", 40);
    let resolveTx!: (value: unknown[]) => void;
    transaction.mockImplementation(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolveTx = resolve;
        })
    );
    const flushPromise = flushHeartbeatBuffer();
    const drainPromise = drainHeartbeatsForShutdown(5000);
    resolveTx([]);
    await expect(flushPromise).resolves.toEqual([]);
    await expect(drainPromise).resolves.toEqual({ dropped: 0 });
  });

  it("drain times out with in-flight count as dropped", async () => {
    await ingest("v1", "alpha", 40);
    let resolveTx!: (value: unknown[]) => void;
    transaction.mockImplementation(
      () =>
        new Promise<unknown[]>((resolve) => {
          resolveTx = resolve;
        })
    );
    const flushPromise = flushHeartbeatBuffer();
    const drainPromise = drainHeartbeatsForShutdown(1000);
    await jest.advanceTimersByTimeAsync(1000);
    await expect(drainPromise).resolves.toEqual({ dropped: 1 });
    resolveTx([]);
    await expect(flushPromise).resolves.toEqual([]);
  });
});
