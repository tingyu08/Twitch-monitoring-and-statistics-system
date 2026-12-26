// AEE（rescore-2 #1）：revenue.service 拆分接線測試——facade 匯出清單、
// 單例、公開/私有委派表面、欄位 accessor 與跨元件 this 分派必須維持
// 原樣，呼叫端零修改。方法存在不夠：prewarm 參數、ensure 起始日、
// setter 後 cleanup、sync 去重都斷言實際接線。
import { readFileSync } from "fs";
import { join } from "path";

jest.mock("../../../db/prisma", () => ({
  prisma: { $queryRaw: jest.fn().mockResolvedValue([]) },
}));
jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    getOrSetWithTags: jest.fn(),
    setWithTags: jest.fn(),
    deleteRevenueCache: jest.fn(),
    get: jest.fn(),
  },
  CacheKeys: {
    revenueSubscriptions: jest.fn(
      (streamerId: string, days: number) => `revenue:subscriptions:${streamerId}:${days}`
    ),
    revenueBits: jest.fn(
      (streamerId: string, days: number) => `revenue:bits:${streamerId}:${days}`
    ),
    revenueOverview: jest.fn((streamerId: string) => `revenue:overview:${streamerId}`),
    revenueTopSupporters: jest.fn(
      (streamerId: string, limit: number) => `revenue:${streamerId}:top-supporters:${limit}`
    ),
  },
  CacheTTL: { SHORT: 30, MEDIUM: 180 },
}));

import * as facade from "../revenue.service";
import { RevenueService, revenueService } from "../revenue.service";
import type { BitsStats, RevenueOverview, SubscriptionStats } from "../revenue.service";

// 型別守衛：3 個公開型別漏 re-export 時 tsc（tsconfig.test.json）會擋。
type _FacadeTypes = [SubscriptionStats, BitsStats, RevenueOverview];

const { cacheManager } = jest.requireMock("../../../utils/cache-manager") as {
  cacheManager: { getOrSetWithTags: jest.Mock };
};

function makeService(): RevenueService {
  return new RevenueService();
}

function stopTimer(service: RevenueService): void {
  const anyService = service as unknown as Record<string, unknown>;
  const timer = anyService.twurpleCleanupTimer as NodeJS.Timeout | null;
  if (timer) clearInterval(timer);
  anyService.twurpleCleanupTimer = null;
}

describe("revenue.service facade wiring (AEE)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    cacheManager.getOrSetWithTags.mockImplementation(
      async (_key: string, resolver: () => Promise<unknown>) => resolver()
    );
  });

  it("exports exactly the original public API", () => {
    expect(Object.keys(facade).sort()).toEqual(
      ["REVENUE_QUERY_TIMEOUT", "RevenueService", "revenueService"].sort()
    );
    expect(facade.REVENUE_QUERY_TIMEOUT).toBe("QUERY_TIMEOUT");
    expect(revenueService).toBeInstanceOf(RevenueService);
  });

  it("submodules do not import the facade (no cycle)", () => {
    for (const file of [
      "revenue.types.ts",
      "revenue.helpers.ts",
      "revenue-bits-agg.service.ts",
      "revenue-twurple-clients.ts",
      "revenue-subscription-sync.service.ts",
      "revenue-stats.service.ts",
    ]) {
      const source = readFileSync(join(__dirname, "..", file), "utf8");
      expect(source).not.toContain('from "./revenue.service"');
    }
  });

  it("keeps public methods and spied private delegation surface", () => {
    const service = makeService();
    const anyService = service as unknown as Record<string, unknown>;
    for (const name of [
      "prewarmRevenueCache",
      "syncSubscriptionSnapshot",
      "getSubscriptionStats",
      "getBitsStats",
      "getRevenueOverview",
      "getTopSupporters",
      "withQueryTimeout",
      "ensureBitsDailyAggFresh",
      "refreshBitsDailyAgg",
      "getLatestBitsDailyAggDateKey",
      "runBitsDailyAggWithRetry",
      "withBitsDailyAggRefreshLock",
      "_syncSubscriptionSnapshotInner",
      "fetchSubscriptionsWithTwurple",
      "startTwurpleCleanupTimer",
      "cleanupTwurpleClients",
      "maxDateKey",
    ]) {
      expect(typeof anyService[name]).toBe("function");
    }
    stopTimer(service);
  });

  it("twurpleClients setter is the map cleanup actually prunes", () => {
    const service = makeService();
    const anyService = service as unknown as Record<string, unknown>;
    const clients = new Map([
      [
        "expired",
        {
          authProvider: null,
          apiClient: null,
          tokenId: "t1",
          refreshFingerprint: null,
          lastUsedAt: 0,
        },
      ],
    ]);
    anyService.twurpleClients = clients;
    (anyService.cleanupTwurpleClients as (now: number) => void)(Date.now());
    expect(clients.size).toBe(0);
    expect(anyService.bitsDailyAggRefreshLocks).toBeInstanceOf(Map);
    stopTimer(service);
    expect(anyService.twurpleCleanupTimer).toBeNull();
  });

  it("instances do not share component state", () => {
    const a = makeService();
    const b = makeService();
    const anyA = a as unknown as Record<string, unknown>;
    const anyB = b as unknown as Record<string, unknown>;
    (anyA.twurpleClients as Map<string, unknown>).set("x", {});
    (anyA.bitsDailyAggRefreshLocks as Map<string, unknown>).set("y", Promise.resolve());
    expect((anyB.twurpleClients as Map<string, unknown>).size).toBe(0);
    expect((anyB.bitsDailyAggRefreshLocks as Map<string, unknown>).size).toBe(0);
    stopTimer(a);
    stopTimer(b);
  });

  it("prewarm calls the three getters with (id), (id, 30), (id, 30)", async () => {
    const service = makeService();
    const overview = jest
      .spyOn(service, "getRevenueOverview")
      .mockResolvedValue({} as RevenueOverview);
    const subs = jest.spyOn(service, "getSubscriptionStats").mockResolvedValue([]);
    const bits = jest.spyOn(service, "getBitsStats").mockResolvedValue([]);
    await service.prewarmRevenueCache("streamer-1");
    expect(overview).toHaveBeenCalledWith("streamer-1");
    expect(subs).toHaveBeenCalledWith("streamer-1", 30);
    expect(bits).toHaveBeenCalledWith("streamer-1", 30);
    stopTimer(service);
  });

  it("getBitsStats routes ensureBitsDailyAggFresh through facade this", async () => {
    const service = makeService();
    const ensure = jest
      .spyOn(service as never, "ensureBitsDailyAggFresh" as never)
      .mockResolvedValue(undefined as never);
    await service.getBitsStats("streamer-1", 7);
    expect(ensure).toHaveBeenCalledTimes(1);
    const [streamerId, startDateKey] = ensure.mock.calls[0] as unknown as [string, string];
    expect(streamerId).toBe("streamer-1");
    const expected = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    expect(startDateKey).toBe(expected);
    stopTimer(service);
  });

  it("ensureBitsDailyAggFresh routes refresh/latest through facade this", async () => {
    const service = makeService();
    const anyService = service as unknown as Record<string, jest.Mock>;
    const refresh = jest
      .spyOn(service as never, "refreshBitsDailyAgg" as never)
      .mockResolvedValue(undefined as never);
    const latest = jest
      .spyOn(service as never, "getLatestBitsDailyAggDateKey" as never)
      .mockResolvedValue(null as never);
    await anyService.ensureBitsDailyAggFresh("streamer-1", "2025-01-01");
    expect(refresh).toHaveBeenCalledWith("streamer-1", "2025-01-01", expect.any(Function));
    expect(latest).toHaveBeenCalledWith("streamer-1");
    stopTimer(service);
  });

  it("concurrent sync for same streamer runs inner once", async () => {
    const service = makeService();
    let release!: () => void;
    const inner = jest
      .spyOn(service as never, "_syncSubscriptionSnapshotInner" as never)
      .mockImplementation(
        (() =>
          new Promise<void>((resolve) => {
            release = resolve;
          })) as never
      );
    const first = service.syncSubscriptionSnapshot("streamer-1");
    const second = service.syncSubscriptionSnapshot("streamer-1");
    release();
    await Promise.all([first, second]);
    expect(inner).toHaveBeenCalledTimes(1);
    stopTimer(service);
  });

  it("overall timeout releases in-flight so next sync refetches", async () => {
    jest.useFakeTimers();
    try {
      const service = makeService();
      const inner = jest
        .spyOn(service as never, "_syncSubscriptionSnapshotInner" as never)
        .mockImplementation((() => new Promise<void>(() => {})) as never);
      const pending = service.syncSubscriptionSnapshot("streamer-1");
      const assertion = expect(pending).rejects.toThrow("Subscription sync timed out");
      jest.advanceTimersByTime(61_000);
      await assertion;
      const retry = service.syncSubscriptionSnapshot("streamer-1");
      retry.catch(() => undefined);
      expect(inner).toHaveBeenCalledTimes(2);
      stopTimer(service);
    } finally {
      jest.useRealTimers();
    }
  });
});
