/**
 * 第 6 輪審查 BU：revenue service 的 20 秒 DB 查詢逾時
 *
 * 用真的 RevenueService.withQueryTimeout + 真的 cacheManager（記憶體），fake timer
 * 推進 20 秒：逾時必須丟 QUERY_TIMEOUT（讓 controller 回 504）、不寫主快取、
 * 不把全 0 寫進 staleKey；只有之前成功查過（staleKey 有真值）才回 stale。
 */

jest.mock("../../../db/prisma", () => {
  const mockPrisma = {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
    subscriptionSnapshot: {
      findFirst: jest.fn(),
    },
  };
  mockPrisma.$transaction.mockImplementation((fn: (tx: typeof mockPrisma) => unknown) =>
    fn(mockPrisma)
  );
  return { prisma: mockPrisma };
});

// 第 6 輪審查 LL：bits 重算前鎖 streamer 資格
jest.mock("../../../utils/viewer-eligibility", () => ({
  lockFollowOwnerEligible: jest.fn().mockResolvedValue(true),
}));

jest.mock("../../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { prisma } from "../../../db/prisma";
import { cacheManager, CacheKeys } from "../../../utils/cache-manager";
import { RevenueService } from "../revenue.service";

const QUERY_TIMEOUT_MS = 20000;

function never<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

describe("RevenueService query timeout (第 6 輪審查 BU)", () => {
  let service: RevenueService;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    cacheManager.clear();
    service = new RevenueService();
    jest
      .spyOn(
        service as unknown as { ensureBitsDailyAggFresh: () => Promise<void> },
        "ensureBitsDailyAggFresh"
      )
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    const timer = (service as unknown as { twurpleCleanupTimer: NodeJS.Timeout | null })
      .twurpleCleanupTimer;
    if (timer) clearInterval(timer);
    cacheManager.clear();
    jest.useRealTimers();
  });

  async function expectTimeout<T>(pending: Promise<T>): Promise<void> {
    const assertion = expect(pending).rejects.toThrow("QUERY_TIMEOUT");
    await jest.advanceTimersByTimeAsync(QUERY_TIMEOUT_MS);
    await assertion;
  }

  it("getSubscriptionStats throws QUERY_TIMEOUT and does not cache []", async () => {
    (prisma.$queryRaw as jest.Mock).mockImplementation(() => never());

    await expectTimeout(service.getSubscriptionStats("s1", 30));

    expect(cacheManager.get(CacheKeys.revenueSubscriptions("s1", 30))).toBeNull();

    // 下一次請求會真的重查，而不是拿到被快取的 []
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([
      {
        // Prisma DateTime 實際回 Date（VP TYP-7 型別改 Date 後 mock 同步）
        snapshotDate: new Date("2026-12-01T00:00:00.000Z"),
        tier1Count: 1,
        tier2Count: 0,
        tier3Count: 0,
        totalSubscribers: 1,
        estimatedRevenue: 2.5,
      },
    ]);
    await expect(service.getSubscriptionStats("s1", 30)).resolves.toHaveLength(1);
  });

  it("getBitsStats throws QUERY_TIMEOUT and does not cache []", async () => {
    (prisma.$queryRaw as jest.Mock).mockImplementation(() => never());

    await expectTimeout(service.getBitsStats("s1", 30));

    expect(cacheManager.get(CacheKeys.revenueBits("s1", 30))).toBeNull();
  });

  it("getRevenueOverview without a real stale value throws and never writes zeros", async () => {
    (prisma.subscriptionSnapshot.findFirst as jest.Mock).mockImplementation(() => never());
    (prisma.$queryRaw as jest.Mock).mockImplementation(() => never());

    await expectTimeout(service.getRevenueOverview("s1"));

    const cacheKey = CacheKeys.revenueOverview("s1");
    expect(cacheManager.get(cacheKey)).toBeNull();
    expect(cacheManager.get(`${cacheKey}:stale`)).toBeNull();
  });

  it("getRevenueOverview returns the last real value marked stale, without caching it", async () => {
    (prisma.subscriptionSnapshot.findFirst as jest.Mock).mockResolvedValueOnce({
      totalSubscribers: 10,
      estimatedRevenue: 25,
      tier1Count: 10,
      tier2Count: 0,
      tier3Count: 0,
    });
    (prisma.$queryRaw as jest.Mock).mockResolvedValueOnce([
      { totalBits: BigInt(100), eventCount: BigInt(1) },
    ]);

    const fresh = await service.getRevenueOverview("s1");
    expect(fresh.stale).toBeUndefined();
    expect(fresh.totalEstimatedRevenue).toBe(26);

    // 主快取過期，下一次查詢逾時
    const cacheKey = CacheKeys.revenueOverview("s1");
    cacheManager.delete(cacheKey);
    (prisma.subscriptionSnapshot.findFirst as jest.Mock).mockImplementation(() => never());
    (prisma.$queryRaw as jest.Mock).mockImplementation(() => never());

    const pending = service.getRevenueOverview("s1");
    await jest.advanceTimersByTimeAsync(QUERY_TIMEOUT_MS);
    const stale = await pending;

    expect(stale).toEqual({ ...fresh, stale: true });
    // stale 回應不寫回主快取，下一次會重查
    expect(cacheManager.get(cacheKey)).toBeNull();
  });

  // 第 6 輪審查 DM：日聚合重算卡住時也要在 20 秒逾時，不能讓請求無限掛著
  describe("bits daily agg refresh hang (第 6 輪審查 DM)", () => {
    beforeEach(() => {
      (
        service as unknown as { ensureBitsDailyAggFresh: jest.Mock }
      ).ensureBitsDailyAggFresh.mockRestore();
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ latest: null }]);
      (prisma.$executeRaw as jest.Mock).mockImplementation(() => never());
    });

    it("getBitsStats throws QUERY_TIMEOUT when the refresh hangs", async () => {
      await expectTimeout(service.getBitsStats("s1", 30));

      expect(cacheManager.get(CacheKeys.revenueBits("s1", 30))).toBeNull();
    });

    it("getRevenueOverview throws QUERY_TIMEOUT when the refresh hangs", async () => {
      await expectTimeout(service.getRevenueOverview("s1"));

      expect(cacheManager.get(CacheKeys.revenueOverview("s1"))).toBeNull();
    });
  });
});
