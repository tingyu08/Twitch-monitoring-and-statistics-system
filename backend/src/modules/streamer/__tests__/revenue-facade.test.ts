// revenue.service 拆分接線測試——facade 匯出清單、
// 單例與公開 API 維持原樣，呼叫端零修改；facade 不再保留只為測試的
// 私有轉接，元件接線經元件實例斷言。方法存在不夠：prewarm 參數、
// ensure 起始日、cleanup、sync 去重都斷言實際接線。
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
      (streamerId: string, limit: number, days: number) =>
        `revenue:${streamerId}:top-supporters:${limit}:${days}d`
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
  const timer = service["twurple"].twurpleCleanupTimer;
  if (timer) clearInterval(timer);
  service["twurple"].twurpleCleanupTimer = null;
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

  it("keeps public methods and no private delegation surface", () => {
    const service = makeService();
    const anyService = service as unknown as Record<string, unknown>;
    for (const name of [
      "prewarmRevenueCache",
      "syncSubscriptionSnapshot",
      "getSubscriptionStats",
      "getBitsStats",
      "getRevenueOverview",
      "getTopSupporters",
    ]) {
      expect(typeof anyService[name]).toBe("function");
    }
    // 元件方法/欄位不再經 facade 轉接，測試直接打元件。
    for (const name of [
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
      "twurpleClients",
      "twurpleCleanupTimer",
      "bitsDailyAggRefreshLocks",
    ]) {
      expect(anyService[name]).toBeUndefined();
    }
    stopTimer(service);
  });

  it("cleanup prunes the twurple clients map", () => {
    const service = makeService();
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
    service["twurple"].twurpleClients = clients;
    service["twurple"].cleanupTwurpleClients(Date.now());
    expect(clients.size).toBe(0);
    expect(service["bitsAgg"].bitsDailyAggRefreshLocks).toBeInstanceOf(Map);
    stopTimer(service);
    expect(service["twurple"].twurpleCleanupTimer).toBeNull();
  });

  it("instances do not share component state", () => {
    const a = makeService();
    const b = makeService();
    a["twurple"].twurpleClients.set("x", {
      authProvider: null,
      apiClient: null,
      tokenId: "t",
      refreshFingerprint: null,
      lastUsedAt: 0,
    });
    a["bitsAgg"].bitsDailyAggRefreshLocks.set("y", Promise.resolve());
    expect(b["twurple"].twurpleClients.size).toBe(0);
    expect(b["bitsAgg"].bitsDailyAggRefreshLocks.size).toBe(0);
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

  it("getBitsStats routes ensureBitsDailyAggFresh to bits-agg component", async () => {
    const service = makeService();
    const ensure = jest
      .spyOn(service["bitsAgg"], "ensureBitsDailyAggFresh")
      .mockResolvedValue(undefined);
    await service.getBitsStats("streamer-1", 7);
    expect(ensure).toHaveBeenCalledTimes(1);
    const [streamerId, startDateKey] = ensure.mock.calls[0] as unknown as [string, string];
    expect(streamerId).toBe("streamer-1");
    const expected = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    expect(startDateKey).toBe(expected);
    stopTimer(service);
  });

  it("ensureBitsDailyAggFresh routes refresh/latest within bits-agg component", async () => {
    const service = makeService();
    const refresh = jest
      .spyOn(service["bitsAgg"], "refreshBitsDailyAgg")
      .mockResolvedValue(undefined);
    const latest = jest
      .spyOn(service["bitsAgg"], "getLatestBitsDailyAggDateKey")
      .mockResolvedValue(null);
    await service["bitsAgg"].ensureBitsDailyAggFresh("streamer-1", "2025-01-01");
    expect(refresh).toHaveBeenCalledWith("streamer-1", "2025-01-01", expect.any(Function));
    expect(latest).toHaveBeenCalledWith("streamer-1");
    stopTimer(service);
  });

  it("concurrent sync for same streamer runs inner once", async () => {
    const service = makeService();
    let release!: () => void;
    const inner = jest.spyOn(service["sync"], "_syncSubscriptionSnapshotInner").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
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
        .spyOn(service["sync"], "_syncSubscriptionSnapshotInner")
        .mockImplementation(() => new Promise<void>(() => {}));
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
