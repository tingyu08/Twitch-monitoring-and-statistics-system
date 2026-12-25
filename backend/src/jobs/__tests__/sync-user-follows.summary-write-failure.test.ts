/**
 * 第 6 輪審查 CT：persistSummaryRows 寫入失敗不再被吞掉，
 * follow-sync 摘要刷新要能偵測失敗並把 viewer 放回 pending 重試。
 * 這裡用真的 viewer.service，只 mock prisma 讓寫入失敗。
 */

jest.mock("fs/promises", () => ({
  readFile: jest.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
  writeFile: jest.fn().mockResolvedValue(undefined),
  rename: jest.fn().mockResolvedValue(undefined),
  mkdir: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn() })) },
}));
jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    // 第 6 輪審查 EV：寫入段包 interactive tx，mock 執行 callback（tx 即 prisma mock）
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const { prisma: mockPrisma } = jest.requireMock("../../db/prisma") as { prisma: unknown };
      return fn(mockPrisma);
    }),

    viewerChannelSummary: { findMany: jest.fn() },
    // 第 6 輪審查 KE：persistSummaryRows 鎖後重讀 lifetime totalMessages
    viewerChannelLifetimeStats: { findMany: jest.fn().mockResolvedValue([]) },
  },
}));
jest.mock("../../utils/viewer-eligibility", () => ({
  ANONYMIZED_USER_ID_PREFIX: "DELETED_USER_",
  lockViewerEligible: jest.fn().mockResolvedValue(true),
  lockFollowOwnerEligible: jest.fn().mockResolvedValue(true),
}));

jest.mock("../../services/twitch-helix.service", () => ({ twurpleHelixService: {} }));
jest.mock("../../utils/crypto.utils", () => ({ decryptToken: jest.fn((v: string) => v) }));
jest.mock("../../utils/cache-manager", () => ({
  cacheManager: { delete: jest.fn(), invalidateTag: jest.fn().mockResolvedValue(undefined) },
  CacheTTL: { SHORT: 30, MEDIUM: 300 },
  getAdaptiveTTL: jest.fn(() => 300),
}));
jest.mock("../../utils/db-retry", () => ({
  retryDatabaseOperation: jest.fn((fn: () => unknown) => fn()),
}));
jest.mock("../../utils/redis-client", () => ({
  isRedisEnabled: jest.fn().mockReturnValue(false),
  redisGetJsonRaw: jest.fn(),
}));
jest.mock("../../utils/esm-import", () => ({
  importPLimit: jest.fn(async () => ({
    default: () => (fn: () => Promise<unknown>) => fn(),
  })),
}));
jest.mock("../../utils/job-circuit-breaker", () => ({
  shouldSkipForCircuitBreaker: jest.fn().mockReturnValue(false),
  recordJobSuccess: jest.fn(),
  recordJobFailure: jest.fn(),
}));

import { prisma as prismaClient } from "../../db/prisma";
import {
  __followSyncMaintenanceTestables as t,
  flushPendingFollowSyncMaintenance,
} from "../../services/summary-refresh-queue.service";
import "../summary-refresh-wiring";

const prisma = prismaClient as unknown as {
  $queryRaw: jest.Mock;
  $executeRaw: jest.Mock;
  viewerChannelSummary: { findMany: jest.Mock };
};

const SOURCE_ROW = {
  id: "c1",
  channelName: "name",
  isLive: 0,
  hasActiveSession: 0,
  currentViewerCount: 0,
  currentStreamStartedAt: null,
  currentGameName: null,
  source: "internal",
  displayName: "disp",
  avatarUrl: "avatar",
  totalWatchTimeMinutes: 1,
  totalMessages: 0,
  lastWatchedAt: null,
  followedAt: null,
};

describe("follow-sync summary refresh with summary write failure", () => {
  afterAll(async () => {
    await flushPendingFollowSyncMaintenance();
  });

  it("puts the viewer back into pending when persistSummaryRows write fails", async () => {
    prisma.$queryRaw.mockResolvedValue([SOURCE_ROW]);
    prisma.viewerChannelSummary.findMany.mockResolvedValue([]);
    prisma.$executeRaw.mockRejectedValue(new Error("insert failed"));
    t.pendingSummaryRefreshViewerIds.add("v-write-fail");

    await t.flushPendingSummaryRefreshes();

    expect(prisma.$executeRaw).toHaveBeenCalled();
    expect(t.pendingSummaryRefreshViewerIds.has("v-write-fail")).toBe(true);
    expect(t.inFlightSummaryRefreshViewerIds.size).toBe(0);
    expect(t.hasSummaryRefreshTimer()).toBe(true);
  });
});
