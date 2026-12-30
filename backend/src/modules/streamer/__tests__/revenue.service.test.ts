jest.mock("../../../db/prisma", () => {
  const mockPrisma = {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    $transaction: jest.fn(),
    streamer: {
      findUnique: jest.fn(),
    },
    subscriptionSnapshot: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
    },
    cheerEvent: {
      groupBy: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    twitchToken: {
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({ status: "active", refreshToken: "enc-refresh" }),
    },
  };
  mockPrisma.$transaction.mockImplementation((fn: (tx: typeof mockPrisma) => unknown) =>
    fn(mockPrisma)
  );
  return { prisma: mockPrisma };
});

// 資格檢查直接 mock 回傳值
jest.mock("../../../utils/viewer-eligibility", () => ({
  lockFollowOwnerEligible: jest.fn(),
}));

jest.mock("../../../utils/esm-import", () => ({
  importTwurpleApi: jest.fn(),
  importTwurpleAuth: jest.fn(),
}));

jest.mock("../../../utils/crypto.utils", () => ({
  decryptToken: jest.fn((v: string) => `dec:${v}`),
  encryptToken: jest.fn((v: string) => `enc:${v}`),
}));

jest.mock("../../../utils/cache-manager", () => ({
  cacheManager: {
    getOrSetWithTags: jest.fn(),
    set: jest.fn(),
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
  CacheTTL: {
    SHORT: 30,
    MEDIUM: 180,
  },
}));

// 查詢逾時 helper 以 jest.fn 包真實作，個別案例可 mockRejectedValueOnce
// 模擬逾時/DB 錯誤，其餘走真逾時邏輯。
jest.mock("../revenue.helpers", () => {
  const actual = jest.requireActual("../revenue.helpers");
  return { ...actual, withRevenueQueryTimeout: jest.fn(actual.withRevenueQueryTimeout) };
});

jest.mock("../../../services/twitch-token-revocation", () => ({
  revokeRefreshedTokensAfterRowDeleted: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../../utils/logger", () => ({
  redactSecrets: jest.fn((v: string) => v),
  hashLogId: (v: string) => v,
  twurpleLoggerOptions: () => ({}),
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { prisma } from "../../../db/prisma";
import { renderRawSql, scopedTable } from "../../../../test-helpers/owner-scope";
import { fake, spyOnPrivate } from "../../../../test-helpers/private-access";
import { cacheManager } from "../../../utils/cache-manager";
import { logger, redactSecrets } from "../../../utils/logger";
import {
  SubscriptionLimitExceededError,
  TwitchPermissionDeniedError,
  TwitchReauthRequiredError,
} from "../../../utils/errors";
import { TimeoutError } from "../../../utils/timeout.utils";
import { decryptToken, encryptToken } from "../../../utils/crypto.utils";
import { importTwurpleApi, importTwurpleAuth } from "../../../utils/esm-import";
import { RevenueService } from "../revenue.service";
import { maxDateKey, withRevenueQueryTimeout } from "../revenue.helpers";
import type { RevenueBitsDailyAgg } from "../revenue-bits-agg.service";
import type { RevenueSubscriptionSync } from "../revenue-subscription-sync.service";
import { lockFollowOwnerEligible } from "../../../utils/viewer-eligibility";
import { revokeRefreshedTokensAfterRowDeleted } from "../../../services/twitch-token-revocation";

describe("RevenueService", () => {
  let service: RevenueService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new RevenueService();
    (cacheManager.getOrSetWithTags as jest.Mock).mockImplementation(
      async (
        _key: string,
        resolver: () => Promise<unknown>,
        _ttl?: number,
        _tags?: string[],
        options?: {
          shouldCache?: (value: unknown) => boolean;
          onFillCommitted?: (value: unknown) => void;
        }
      ) => {
        const value = await resolver();
        // mock 模擬 fill 確定寫入，觸發 onFillCommitted
        if (options?.shouldCache?.(value) !== false) {
          options?.onFillCommitted?.(value);
        }
        return value;
      }
    );
    (lockFollowOwnerEligible as jest.Mock).mockResolvedValue(true);
    // overview 本月快照預設無（monthToDate 折算 null），各測試可覆寫
    (prisma.subscriptionSnapshot.findMany as jest.Mock).mockResolvedValue([]);
    // 世代守衛讀列預設（各測試可覆寫；clearAllMocks 不清實作）
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: "enc-refresh",
    });
  });

  afterEach(() => {
    const timer = service["twurple"].twurpleCleanupTimer;
    if (timer) {
      clearInterval(timer);
      service["twurple"].twurpleCleanupTimer = null;
    }
  });

  it("getSubscriptionStats validates streamerId", async () => {
    await expect(service.getSubscriptionStats("", 30)).rejects.toThrow("Invalid streamerId");
  });

  it("getSubscriptionStats validates days range", async () => {
    await expect(service.getSubscriptionStats("streamer-1", 0)).rejects.toThrow(
      "Days must be between"
    );
  });

  it("getSubscriptionStats maps snapshot rows", async () => {
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([
      {
        snapshotDate: new Date("2025-01-01T00:00:00.000Z"),
        tier1Count: 3,
        tier2Count: 1,
        tier3Count: 0,
        totalSubscribers: 4,
        estimatedRevenue: null,
      },
    ]);

    const data = await service.getSubscriptionStats("streamer-1", 30);

    expect(data).toEqual([
      {
        date: "2025-01-01",
        tier1Count: 3,
        tier2Count: 1,
        tier3Count: 0,
        totalSubscribers: 4,
        estimatedRevenue: 0,
      },
    ]);
  });

  // 逾時不再吞成 []，往上丟 QUERY_TIMEOUT 讓 controller 回 504
  it("getSubscriptionStats rethrows QUERY_TIMEOUT", async () => {
    (withRevenueQueryTimeout as jest.Mock).mockRejectedValueOnce(
      new TimeoutError("QUERY_TIMEOUT", 20000, "QUERY_TIMEOUT")
    );

    await expect(service.getSubscriptionStats("streamer-1", 30)).rejects.toThrow("QUERY_TIMEOUT");
    expect(logger.error).toHaveBeenCalledWith(
      "RevenueService",
      expect.stringContaining("getSubscriptionStats query timeout")
    );
  });

  it("getBitsStats validates inputs", async () => {
    await expect(service.getBitsStats("", 30)).rejects.toThrow("Invalid streamerId");
    await expect(service.getBitsStats("streamer-1", 400)).rejects.toThrow("Days must be between");
  });

  it("getBitsStats maps aggregate rows（date String 欄、Int 欄回 number）", async () => {
    spyOnPrivate<RevenueBitsDailyAgg["ensureBitsDailyAggFresh"]>(
      service["bitsAgg"],
      "ensureBitsDailyAggFresh"
    ).mockResolvedValue(undefined);
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([
      { date: "2025-01-01", totalBits: 100, eventCount: 2 },
      { date: "2025-01-02", totalBits: 50, eventCount: 1 },
    ]);

    const data = await service.getBitsStats("streamer-1", 30);

    expect(data).toEqual([
      { date: "2025-01-01", totalBits: 100, estimatedRevenue: 1, eventCount: 2 },
      { date: "2025-01-02", totalBits: 50, estimatedRevenue: 0.5, eventCount: 1 },
    ]);
  });

  it("getBitsStats rethrows QUERY_TIMEOUT", async () => {
    spyOnPrivate<RevenueBitsDailyAgg["ensureBitsDailyAggFresh"]>(
      service["bitsAgg"],
      "ensureBitsDailyAggFresh"
    ).mockResolvedValue(undefined);
    (withRevenueQueryTimeout as jest.Mock).mockRejectedValueOnce(
      new TimeoutError("QUERY_TIMEOUT", 20000, "QUERY_TIMEOUT")
    );

    await expect(service.getBitsStats("streamer-1", 30)).rejects.toThrow("QUERY_TIMEOUT");
    expect(logger.error).toHaveBeenCalledWith(
      "RevenueService",
      expect.stringContaining("getBitsStats query timeout")
    );
  });

  it("getRevenueOverview returns computed payload and writes stale cache", async () => {
    // 凍結 3/15：本月快照平均 (20+40)/2=30，折算 30×15/30=15；
    // 最新費率 25 刻意不同，證明用平均不用最新外推
    jest.useFakeTimers({
      now: new Date("2026-03-15T12:00:00.000Z"),
      doNotFake: ["setTimeout", "clearTimeout"],
    });
    spyOnPrivate<RevenueBitsDailyAgg["ensureBitsDailyAggFresh"]>(
      service["bitsAgg"],
      "ensureBitsDailyAggFresh"
    ).mockResolvedValue(undefined);
    (prisma.subscriptionSnapshot.findFirst as jest.Mock).mockResolvedValue({
      totalSubscribers: 10,
      estimatedRevenue: 25,
      tier1Count: 8,
      tier2Count: 2,
      tier3Count: 0,
    });
    (prisma.subscriptionSnapshot.findMany as jest.Mock).mockResolvedValue([
      { estimatedRevenue: 20 },
      { estimatedRevenue: 40 },
    ]);
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([
      { totalBits: BigInt(300), eventCount: BigInt(3) },
    ]);

    const data = await service.getRevenueOverview("streamer-1");
    jest.useRealTimers();

    expect(data).toEqual({
      subscriptions: {
        hasSnapshot: true,
        current: 10,
        estimatedMonthlyRevenue: 25,
        tier1: 8,
        tier2: 2,
        tier3: 0,
      },
      bits: {
        totalBits: 300,
        estimatedRevenue: 3,
        eventCount: 3,
      },
      totalEstimatedRevenue: 28,
      monthToDate: {
        startDate: "2026-03-01",
        endDate: "2026-03-15",
        days: 15,
        snapshotDays: 2,
        subscriptionRevenue: 15,
        totalRevenue: 18,
      },
    });
    expect(cacheManager["setWithTags"]).toHaveBeenCalled();
  });

  it("getRevenueOverview returns stale cache (marked) on timeout", async () => {
    spyOnPrivate<RevenueBitsDailyAgg["ensureBitsDailyAggFresh"]>(
      service["bitsAgg"],
      "ensureBitsDailyAggFresh"
    ).mockResolvedValue(undefined);
    (withRevenueQueryTimeout as jest.Mock).mockRejectedValueOnce(
      new TimeoutError("QUERY_TIMEOUT", 20000, "QUERY_TIMEOUT")
    );
    (cacheManager.get as jest.Mock).mockReturnValue({
      subscriptions: {
        hasSnapshot: true,
        current: 1,
        estimatedMonthlyRevenue: 2,
        tier1: 1,
        tier2: 0,
        tier3: 0,
      },
      bits: { totalBits: 10, estimatedRevenue: 0.1, eventCount: 1 },
      totalEstimatedRevenue: 2.1,
      monthToDate: {
        startDate: "2026-03-01",
        endDate: "2026-03-15",
        days: 15,
        snapshotDays: 1,
        subscriptionRevenue: 1,
        totalRevenue: 1.1,
      },
    });

    const data = await service.getRevenueOverview("streamer-1");

    expect(data).toEqual(
      expect.objectContaining({
        subscriptions: expect.objectContaining({ current: 1 }),
        stale: true,
      })
    );
  });

  it("getTopSupporters validates limit and maps null names", async () => {
    await expect(service.getTopSupporters("streamer-1", 0)).rejects.toThrow(
      "Limit must be between"
    );
    await expect(service.getTopSupporters("streamer-1", 10, 0)).rejects.toThrow(
      "Days must be between"
    );

    (prisma.$queryRaw as jest.Mock).mockResolvedValue([
      { userName: null, totalBits: BigInt(0), eventCount: BigInt(2) },
      { userName: "Alice", totalBits: BigInt(1500), eventCount: BigInt(3) },
    ]);

    const rows = await service.getTopSupporters("streamer-1", 10);

    expect(rows).toEqual([
      { userName: "Unknown", totalBits: 0, eventCount: 2 },
      { userName: "Alice", totalBits: 1500, eventCount: 3 },
    ]);
    // 一條 SQL 取代 groupBy + 逐人 findFirst
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.cheerEvent.groupBy).not.toHaveBeenCalled();
    expect(prisma.cheerEvent.findFirst).not.toHaveBeenCalled();
    const sql = (prisma.$queryRaw as jest.Mock).mock.calls[0][0].join("?");
    expect(sql).toContain("GROUP BY");
    expect(sql).toContain("LEFT JOIN LATERAL");
    // 排行限定期間（cheeredDate 與每日圖同欄同起點），非全歷史
    expect(sql).toContain('"cheeredDate" >=');
    // 3 分鐘快取（MEDIUM=180），tag 掛 streamer 供既有失效路徑清除
    expect(cacheManager.getOrSetWithTags).toHaveBeenCalledWith(
      "revenue:streamer-1:top-supporters:10:30d",
      expect.any(Function),
      180,
      ["streamer:streamer-1", "revenue:top-supporters"],
      expect.objectContaining({ schema: expect.anything() })
    );
  });

  // 少了 streamerId 條件或綁錯人就會看到別人的收益
  describe("owner scoping", () => {
    beforeEach(() => {
      spyOnPrivate<RevenueBitsDailyAgg["ensureBitsDailyAggFresh"]>(
        service["bitsAgg"],
        "ensureBitsDailyAggFresh"
      ).mockResolvedValue(undefined);
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
    });

    it.each<[string, () => Promise<unknown>, string[]]>([
      [
        "getSubscriptionStats",
        () => service.getSubscriptionStats("streamer-1", 30),
        [`FROM subscription_snapshots WHERE "streamerId" = 'streamer-1' AND "snapshotDate" >=`],
      ],
      [
        "getBitsStats",
        () => service.getBitsStats("streamer-1", 30),
        [`FROM cheer_daily_agg WHERE "streamerId" = 'streamer-1' AND date >=`],
      ],
      [
        "getRevenueOverview",
        () => service.getRevenueOverview("streamer-1"),
        [`FROM cheer_daily_agg WHERE "streamerId" = 'streamer-1' AND date >=`],
      ],
      [
        // 排行彙總與取最新名稱是同一條 SQL 的兩段子查詢，各有一個條件
        "getTopSupporters",
        () => service.getTopSupporters("streamer-1", 10, 30),
        [
          `FROM cheer_events WHERE "streamerId" = 'streamer-1' AND "isAnonymous" = false`,
          `FROM cheer_events WHERE "streamerId" = 'streamer-1' AND "twitchUserId" = agg.`,
        ],
      ],
      [
        "getLatestBitsDailyAggDateKey",
        () => service["bitsAgg"].getLatestBitsDailyAggDateKey("streamer-1"),
        [`FROM cheer_daily_agg WHERE "streamerId" = 'streamer-1'`],
      ],
    ])("%s raw SQL only reads the requested streamer", async (_name, run, conditions) => {
      await run();

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      const sql = renderRawSql((prisma.$queryRaw as jest.Mock).mock.calls[0]);
      for (const condition of conditions) expect(sql).toContain(condition);
    });

    it("getRevenueOverview only reads the requested streamer's snapshots", async () => {
      const snapshotDate = new Date();
      snapshotDate.setUTCHours(0, 0, 0, 0);
      const snapshots = scopedTable([
        { streamerId: "streamer-2", snapshotDate, totalSubscribers: 900, estimatedRevenue: 900 },
        { streamerId: "streamer-1", snapshotDate, totalSubscribers: 10, estimatedRevenue: 30 },
      ]);
      const model = prisma.subscriptionSnapshot;
      (model.findFirst as jest.Mock).mockImplementation(snapshots.findFirst);
      (model.findMany as jest.Mock).mockImplementation(snapshots.findMany);

      const data = await service.getRevenueOverview("streamer-1");

      expect(data.subscriptions.current).toBe(10);
      expect(data.monthToDate).toMatchObject({ snapshotDays: 1 });
    });
  });

  it("withRevenueQueryTimeout returns operation result", async () => {
    const result = await withRevenueQueryTimeout(async () => "ok", 10);
    expect(result).toBe("ok");
  });

  it("withRevenueQueryTimeout rejects on timeout", async () => {
    jest.useFakeTimers();
    const pending = withRevenueQueryTimeout(() => new Promise(() => {}), 5);
    jest.advanceTimersByTime(10);
    await expect(pending).rejects.toThrow("QUERY_TIMEOUT");
    jest.useRealTimers();
  });

  it("runBitsDailyAggWithRetry retries and succeeds", async () => {
    const op = jest
      .fn()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(undefined);
    jest.useFakeTimers();
    const pending = service["bitsAgg"].runBitsDailyAggWithRetry("agg", op);
    await jest.advanceTimersByTimeAsync(1000);
    await pending;
    jest.useRealTimers();

    expect(op).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "RevenueService",
      expect.stringContaining("retrying in"),
      expect.any(Error)
    );
  });

  it("runBitsDailyAggWithRetry throws after max retries", async () => {
    const op = jest.fn().mockRejectedValue(new Error("still failing"));
    jest.useFakeTimers();
    const pending = service["bitsAgg"].runBitsDailyAggWithRetry("agg", op);
    const assertion = expect(pending).rejects.toThrow("still failing");
    await jest.advanceTimersByTimeAsync(1000);
    await assertion;
    jest.useRealTimers();
    expect(op).toHaveBeenCalledTimes(3);
  });

  // 57014 不立即重試，轉 TimeoutError 讓 stale 回退/504 接手
  it("runBitsDailyAggWithRetry does not retry statement timeout (AEZ)", async () => {
    const timeout = Object.assign(new Error("canceling statement due to statement timeout"), {
      code: "57014",
    });
    const op = jest.fn().mockRejectedValue(timeout);
    await expect(service["bitsAgg"].runBitsDailyAggWithRetry("agg", op)).rejects.toMatchObject({
      code: "QUERY_TIMEOUT",
    });
    expect(op).toHaveBeenCalledTimes(1);
  });

  // 重算要能走 (streamerId, cheeredDate) 索引，不可對欄位套 DATE()
  it("refreshBitsDailyAgg filters on the raw cheeredDate column so the index is usable", async () => {
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);

    await service["bitsAgg"].refreshBitsDailyAgg("streamer-1", "2025-01-01");

    const [strings, ...values] = (prisma.$executeRaw as jest.Mock).mock.calls[0];
    const sql = (strings as string[]).join("?");
    expect(sql).not.toMatch(/DATE\("cheeredDate"\)/);
    expect(sql).toMatch(/"cheeredDate" >= \?::date/);
    expect(sql).toMatch(/"cheeredDate"::date as date/);
    expect(sql).toMatch(/GROUP BY "streamerId", "cheeredDate"::date/);
    expect(values).toEqual(["streamer-1", "2025-01-01"]);
  });

  it("ensureBitsDailyAggFresh bootstraps from the requested start date", async () => {
    (cacheManager.getOrSetWithTags as jest.Mock).mockImplementation(
      async (_key: string, resolver: () => Promise<unknown>) => resolver()
    );
    spyOnPrivate<RevenueBitsDailyAgg["getLatestBitsDailyAggDateKey"]>(
      service["bitsAgg"],
      "getLatestBitsDailyAggDateKey"
    ).mockResolvedValue(null);
    const refreshSpy = spyOnPrivate<RevenueBitsDailyAgg["refreshBitsDailyAgg"]>(
      service["bitsAgg"],
      "refreshBitsDailyAgg"
    ).mockResolvedValue(undefined);

    await service["bitsAgg"].ensureBitsDailyAggFresh("streamer-1", "2025-01-01");

    expect(refreshSpy).toHaveBeenCalledTimes(2);
    expect(refreshSpy).toHaveBeenNthCalledWith(1, "streamer-1", "2025-01-01", expect.any(Function));
  });

  // 先查短範圍再查長範圍時，長範圍的 bootstrap 不能因為短範圍
  // 已寫入的資料就跳過，必須從長範圍起點重算，否則較早的日子永久少算。
  it("ensureBitsDailyAggFresh rebuilds a longer range after a shorter one (DG)", async () => {
    const cached = new Set<string>();
    (cacheManager.getOrSetWithTags as jest.Mock).mockImplementation(
      async (key: string, resolver: () => Promise<unknown>) => {
        if (cached.has(key)) return true;
        cached.add(key);
        return resolver();
      }
    );
    const toKey = (d: Date) => d.toISOString().slice(0, 10);
    const daysAgoKey = (n: number) => {
      const d = new Date();
      d.setDate(d.getDate() - n);
      d.setHours(0, 0, 0, 0);
      return toKey(d);
    };
    // 7 天範圍重算後聚合表已有最新資料
    spyOnPrivate<RevenueBitsDailyAgg["getLatestBitsDailyAggDateKey"]>(
      service["bitsAgg"],
      "getLatestBitsDailyAggDateKey"
    ).mockResolvedValue(daysAgoKey(0));
    const refreshSpy = spyOnPrivate<RevenueBitsDailyAgg["refreshBitsDailyAgg"]>(
      service["bitsAgg"],
      "refreshBitsDailyAgg"
    ).mockResolvedValue(undefined);

    await service["bitsAgg"].ensureBitsDailyAggFresh("streamer-1", daysAgoKey(7));
    refreshSpy.mockClear();
    await service["bitsAgg"].ensureBitsDailyAggFresh("streamer-1", daysAgoKey(90));

    expect(refreshSpy).toHaveBeenCalledWith("streamer-1", daysAgoKey(90), expect.any(Function));
  });

  // cheer_daily_agg 只由重算寫入，聚合表最新一天早於 3 天前時
  // 要從那天起重算，否則「超過 3 天沒人看收益頁」期間的 cheer 永遠不會進聚合表。
  describe("ensureBitsDailyAggFresh gap fill (DF)", () => {
    const toKey = (d: Date) => d.toISOString().slice(0, 10);
    const recentKey = () => {
      const d = new Date();
      d.setDate(d.getDate() - 3);
      d.setHours(0, 0, 0, 0);
      return toKey(d);
    };

    beforeEach(() => {
      (cacheManager.getOrSetWithTags as jest.Mock).mockImplementation(
        async (_key: string, resolver: () => Promise<unknown>) => resolver()
      );
    });

    it("refreshes from the latest agg date when it is older than the recent window", async () => {
      spyOnPrivate<RevenueBitsDailyAgg["getLatestBitsDailyAggDateKey"]>(
        service["bitsAgg"],
        "getLatestBitsDailyAggDateKey"
      ).mockResolvedValue("2025-03-01");
      const refreshSpy = spyOnPrivate<RevenueBitsDailyAgg["refreshBitsDailyAgg"]>(
        service["bitsAgg"],
        "refreshBitsDailyAgg"
      ).mockResolvedValue(undefined);

      await service["bitsAgg"].ensureBitsDailyAggFresh("streamer-1", "2025-01-01");

      expect(refreshSpy).toHaveBeenCalledWith("streamer-1", "2025-03-01", expect.any(Function));
    });

    it("never refreshes earlier than the requested start date", async () => {
      spyOnPrivate<RevenueBitsDailyAgg["getLatestBitsDailyAggDateKey"]>(
        service["bitsAgg"],
        "getLatestBitsDailyAggDateKey"
      ).mockResolvedValue("2024-06-01");
      const refreshSpy = spyOnPrivate<RevenueBitsDailyAgg["refreshBitsDailyAgg"]>(
        service["bitsAgg"],
        "refreshBitsDailyAgg"
      ).mockResolvedValue(undefined);

      await service["bitsAgg"].ensureBitsDailyAggFresh("streamer-1", "2025-01-01");

      expect(refreshSpy).toHaveBeenCalledWith("streamer-1", "2025-01-01", expect.any(Function));
    });

    it("keeps the 3-day window when the agg table is up to date", async () => {
      spyOnPrivate<RevenueBitsDailyAgg["getLatestBitsDailyAggDateKey"]>(
        service["bitsAgg"],
        "getLatestBitsDailyAggDateKey"
      ).mockResolvedValue(toKey(new Date()));
      const refreshSpy = spyOnPrivate<RevenueBitsDailyAgg["refreshBitsDailyAgg"]>(
        service["bitsAgg"],
        "refreshBitsDailyAgg"
      ).mockResolvedValue(undefined);

      await service["bitsAgg"].ensureBitsDailyAggFresh("streamer-1", "2025-01-01");

      expect(refreshSpy).toHaveBeenCalledWith("streamer-1", recentKey(), expect.any(Function));
    });

    it("getLatestBitsDailyAggDateKey returns null when no rows", async () => {
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([{ latest: null }]);
      await expect(
        service["bitsAgg"].getLatestBitsDailyAggDateKey("streamer-1")
      ).resolves.toBeNull();
    });
  });

  it("syncSubscriptionSnapshot maps overall timeout error", async () => {
    jest.useFakeTimers();
    spyOnPrivate<RevenueSubscriptionSync["_syncSubscriptionSnapshotInner"]>(
      service["sync"],
      "_syncSubscriptionSnapshotInner"
    ).mockImplementation(() => new Promise(() => {}));

    const pending = service.syncSubscriptionSnapshot("streamer-1");
    jest.advanceTimersByTime(61_000);
    // 整體逾時必須是 TimeoutError 型別（controller 靠型別回 504）
    const { TimeoutError } = await import("../../../utils/timeout.utils");
    await expect(pending).rejects.toBeInstanceOf(TimeoutError);
    await expect(pending).rejects.toThrow("Subscription sync timed out");
    jest.useRealTimers();
  });

  it("syncSubscriptionSnapshot handles undefined timer handle", async () => {
    const timeoutSpy = jest
      .spyOn(global, "setTimeout")
      .mockReturnValue(undefined as unknown as NodeJS.Timeout);
    spyOnPrivate<RevenueSubscriptionSync["_syncSubscriptionSnapshotInner"]>(
      service["sync"],
      "_syncSubscriptionSnapshotInner"
    ).mockResolvedValue(undefined);

    await expect(service.syncSubscriptionSnapshot("streamer-1")).resolves.toBeUndefined();

    timeoutSpy.mockRestore();
  });

  it("_syncSubscriptionSnapshotInner throws when streamer or token missing", async () => {
    (prisma.streamer.findUnique as jest.Mock).mockResolvedValue(null);
    await expect(service["sync"]._syncSubscriptionSnapshotInner("streamer-1")).rejects.toThrow(
      "Streamer not found or no valid token"
    );
  });

  it("_syncSubscriptionSnapshotInner upserts snapshot on success", async () => {
    (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({
      twitchUserId: "broadcaster-1",
      twitchTokens: [{ id: "t1", accessToken: "a", refreshToken: "r" }],
    });
    spyOnPrivate<RevenueSubscriptionSync["fetchSubscriptionsWithTwurple"]>(
      service["sync"],
      "fetchSubscriptionsWithTwurple"
    ).mockResolvedValue({
      total: 5,
      tier1: 4,
      tier2: 1,
      tier3: 0,
    });

    await service["sync"]._syncSubscriptionSnapshotInner("streamer-1");

    expect(prisma.subscriptionSnapshot.upsert).toHaveBeenCalledTimes(1);
  });

  // 抓資料期間刪帳，晚到快照不寫回匿名列、靜默跳過
  it("_syncSubscriptionSnapshotInner skips upsert when streamer no longer eligible", async () => {
    (prisma.streamer.findUnique as jest.Mock).mockResolvedValue({
      twitchUserId: "broadcaster-1",
      twitchTokens: [{ id: "t1", accessToken: "a", refreshToken: "r" }],
    });
    spyOnPrivate<RevenueSubscriptionSync["fetchSubscriptionsWithTwurple"]>(
      service["sync"],
      "fetchSubscriptionsWithTwurple"
    ).mockResolvedValue({
      total: 5,
      tier1: 4,
      tier2: 1,
      tier3: 0,
    });
    (lockFollowOwnerEligible as jest.Mock).mockResolvedValue(false);

    await expect(
      service["sync"]._syncSubscriptionSnapshotInner("streamer-1")
    ).resolves.toBeUndefined();
    expect(prisma.subscriptionSnapshot.upsert).not.toHaveBeenCalled();
  });

  it("fetchSubscriptionsWithTwurple throws when client env is missing", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "";
    process.env.TWITCH_CLIENT_SECRET = "";
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: class {} });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: class {} });

    await expect(
      service["sync"].fetchSubscriptionsWithTwurple("b1", {
        id: "t1",
        accessToken: "a",
        refreshToken: "r",
      })
    ).rejects.toThrow("Missing TWITCH_CLIENT_ID or TWITCH_CLIENT_SECRET");

    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("fetchSubscriptionsWithTwurple throws when refresh token is missing", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    class FakeAuth {
      onRefresh = jest.fn();
      addUserForToken = jest.fn();
    }
    class FakeApi {}
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });

    await expect(
      service["sync"].fetchSubscriptionsWithTwurple("b1", {
        id: "t1",
        accessToken: "a",
        refreshToken: null,
      })
    ).rejects.toThrow("No refresh token available for revenue sync");

    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("fetchSubscriptionsWithTwurple reuses cached client and counts first page", async () => {
    const now = Date.now();
    service["twurple"].twurpleClients.set(
      "b1",
      fake({
        authProvider: {},
        apiClient: {
          subscriptions: {
            getSubscriptions: jest.fn().mockResolvedValue({
              data: [{ tier: "1000" }, { tier: "2000" }, { tier: "3000" }],
            }),
            getSubscriptionsPaginated: jest.fn(),
          },
        },
        tokenId: "t1",
        refreshFingerprint: "10f72e48396a885a228c624ef516f03862b343f587707fd9e87f7e678e31c826",
        lastUsedAt: now,
      })
    );

    const result = await service["sync"].fetchSubscriptionsWithTwurple("b1", {
      id: "t1",
      accessToken: "a",
      refreshToken: "r",
    });

    expect(result).toEqual({ total: 3, tier1: 1, tier2: 1, tier3: 1 });
    expect(importTwurpleApi).toHaveBeenCalledTimes(1);
    // 快取比對指紋需解密 refresh 一次，但不重建 client
    expect(decryptToken).toHaveBeenCalledWith("r");
    expect(encryptToken).not.toHaveBeenCalled();
  });

  // DB refresh 已被別路徑換新（指紋不符）重建 provider，
  // 不沿用世代過時的快取 client。
  it("rebuilds cached client when refresh fingerprint changed (AAR)", async () => {
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "secret";
    class FakeAuth {
      onRefresh = jest.fn();
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }
    class FakeApi {
      subscriptions = {
        getSubscriptions: jest.fn().mockResolvedValue({ data: [{ tier: "1000" }] }),
        getSubscriptionsPaginated: jest.fn(),
      };
    }
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });
    service["twurple"].twurpleClients.set(
      "b1",
      fake({
        authProvider: {},
        apiClient: { subscriptions: { getSubscriptions: jest.fn() } },
        tokenId: "t1",
        refreshFingerprint: "stale-fingerprint",
        lastUsedAt: Date.now(),
      })
    );
    const result = await service["sync"].fetchSubscriptionsWithTwurple("b1", {
      id: "t1",
      accessToken: "a",
      refreshToken: "r",
    });
    expect(result.total).toBe(1);
    expect(importTwurpleAuth).toHaveBeenCalled();
    expect(service["twurple"].twurpleClients.get("b1")!.refreshFingerprint).not.toBe(
      "stale-fingerprint"
    );
  });

  it("startTwurpleCleanupTimer returns early if already started", () => {
    const existing = setInterval(() => {}, 1000);
    service["twurple"].twurpleCleanupTimer = existing;

    service["twurple"].startTwurpleCleanupTimer();

    expect(service["twurple"].twurpleCleanupTimer).toBe(existing);
    clearInterval(existing);
  });

  it("cleanupTwurpleClients removes stale and evicts overflow", () => {
    const now = Date.now();
    service["twurple"].twurpleClientMaxEntries = 1;
    service["twurple"].twurpleClients.set(
      "old",
      fake({
        authProvider: {},
        apiClient: {},
        tokenId: "a",
        lastUsedAt: now - 999999,
      })
    );
    service["twurple"].twurpleClients.set(
      "k1",
      fake({
        authProvider: {},
        apiClient: {},
        tokenId: "1",
        lastUsedAt: now,
      })
    );
    service["twurple"].twurpleClients.set(
      "k2",
      fake({
        authProvider: {},
        apiClient: {},
        tokenId: "2",
        lastUsedAt: now,
      })
    );

    service["twurple"].cleanupTwurpleClients(now);

    expect(service["twurple"].twurpleClients.has("old")).toBe(false);
    expect(service["twurple"].twurpleClients.size).toBeLessThanOrEqual(1);
  });

  it("refreshBitsDailyAgg executes raw SQL", async () => {
    (prisma.$executeRaw as jest.Mock).mockResolvedValue(1);
    await service["bitsAgg"].refreshBitsDailyAgg("streamer-1", "2025-01-01");
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("prewarmRevenueCache settles all requests", async () => {
    jest.spyOn(service, "getRevenueOverview").mockResolvedValue({
      subscriptions: {
        hasSnapshot: false,
        current: 0,
        estimatedMonthlyRevenue: 0,
        tier1: 0,
        tier2: 0,
        tier3: 0,
      },
      bits: { totalBits: 0, estimatedRevenue: 0, eventCount: 0 },
      totalEstimatedRevenue: 0,
      monthToDate: {
        startDate: "2025-01-01",
        endDate: "2025-01-07",
        days: 7,
        snapshotDays: 0,
        subscriptionRevenue: null,
        totalRevenue: 0,
      },
    });
    jest.spyOn(service, "getSubscriptionStats").mockRejectedValue(new Error("x"));
    jest.spyOn(service, "getBitsStats").mockResolvedValue([]);

    await expect(service.prewarmRevenueCache("streamer-1")).resolves.toBeUndefined();
  });

  it("syncSubscriptionSnapshot rethrows non-timeout errors", async () => {
    spyOnPrivate<RevenueSubscriptionSync["_syncSubscriptionSnapshotInner"]>(
      service["sync"],
      "_syncSubscriptionSnapshotInner"
    ).mockRejectedValueOnce(new Error("other failure"));

    await expect(service.syncSubscriptionSnapshot("streamer-1")).rejects.toThrow("other failure");
  });

  it("getSubscriptionStats rethrows unexpected errors", async () => {
    (withRevenueQueryTimeout as jest.Mock).mockRejectedValueOnce(new Error("db boom"));
    await expect(service.getSubscriptionStats("streamer-1", 30)).rejects.toThrow("db boom");
  });

  it("getBitsStats rethrows unexpected errors", async () => {
    spyOnPrivate<RevenueBitsDailyAgg["ensureBitsDailyAggFresh"]>(
      service["bitsAgg"],
      "ensureBitsDailyAggFresh"
    ).mockResolvedValue(undefined);
    (withRevenueQueryTimeout as jest.Mock).mockRejectedValueOnce(new Error("db boom"));
    await expect(service.getBitsStats("streamer-1", 30)).rejects.toThrow("db boom");
  });

  // 沒有真舊值時不再造全 0 fallback（也不寫進 staleKey），直接丟 QUERY_TIMEOUT
  it("getRevenueOverview validates streamerId and throws QUERY_TIMEOUT when stale missing", async () => {
    await expect(service.getRevenueOverview("")).rejects.toThrow("Invalid streamerId");

    spyOnPrivate<RevenueBitsDailyAgg["ensureBitsDailyAggFresh"]>(
      service["bitsAgg"],
      "ensureBitsDailyAggFresh"
    ).mockResolvedValue(undefined);
    (withRevenueQueryTimeout as jest.Mock).mockRejectedValueOnce(
      new TimeoutError("QUERY_TIMEOUT", 20000, "QUERY_TIMEOUT")
    );
    (cacheManager.get as jest.Mock).mockReturnValue(undefined);

    await expect(service.getRevenueOverview("streamer-1")).rejects.toThrow("QUERY_TIMEOUT");
    expect(cacheManager.set).not.toHaveBeenCalled();
  });

  it("getTopSupporters validates streamerId", async () => {
    await expect(service.getTopSupporters("", 10)).rejects.toThrow("Invalid streamerId");
  });

  it("fetchSubscriptionsWithTwurple builds new client and updates refreshed token", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    let refreshCb:
      | ((
          uid: string,
          token: { accessToken: string; refreshToken?: string; expiresIn?: number }
        ) => Promise<void>)
      | undefined;

    class FakeAuth {
      onRefresh = jest.fn((cb: NonNullable<typeof refreshCb>) => {
        refreshCb = cb;
      });
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }

    class FakeApi {
      subscriptions = {
        getSubscriptions: jest.fn().mockResolvedValue({ data: [{ tier: "1000" }] }),
        getSubscriptionsPaginated: jest.fn(),
      };
    }

    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });
    (prisma.twitchToken.updateMany as jest.Mock).mockResolvedValue({ count: 1 });

    const result = await service["sync"].fetchSubscriptionsWithTwurple("b2", {
      id: "token-2",
      accessToken: "enc-access",
      refreshToken: "enc-refresh",
    });

    void refreshCb?.("u", { accessToken: "new-a", refreshToken: "new-r", expiresIn: 3600 });
    await new Promise((resolve) => setImmediate(resolve));

    expect(result.total).toBe(1);
    expect(decryptToken).toHaveBeenCalledWith("enc-access");
    expect(prisma.twitchToken.updateMany).toHaveBeenCalledTimes(1);
    expect(encryptToken).toHaveBeenCalledWith("new-a");

    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  // 列已刪除（count 0）撤銷新 token
  it("revokes refreshed token when token row was deleted (GK)", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "secret";

    let refreshCb:
      | ((
          uid: string,
          token: { accessToken: string; refreshToken?: string; expiresIn?: number }
        ) => Promise<void>)
      | undefined;
    class FakeAuth {
      onRefresh = jest.fn((cb: NonNullable<typeof refreshCb>) => {
        refreshCb = cb;
      });
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }
    class FakeApi {
      subscriptions = {
        getSubscriptions: jest.fn().mockResolvedValue({ data: [{ tier: "1000" }] }),
        getSubscriptionsPaginated: jest.fn(),
      };
    }
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });
    // 列消失以 findUnique null 判定（missing）
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue(null);

    await service["sync"].fetchSubscriptionsWithTwurple("b-deleted", {
      id: "token-deleted",
      streamerId: "s-deleted",
      viewerId: null,
      accessToken: "enc-access",
      refreshToken: "enc-refresh",
    });
    void refreshCb?.("u", { accessToken: "new-a", refreshToken: "new-r", expiresIn: 3600 });
    await new Promise((resolve) => setImmediate(resolve));

    expect(revokeRefreshedTokensAfterRowDeleted).toHaveBeenCalledWith("new-a", "new-r", {
      streamerId: "s-deleted",
      viewerId: null,
    });

    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("fetchSubscriptionsWithTwurple handles paginator path and permission errors", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    class FakeAuth {
      onRefresh = jest.fn();
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }

    // paginator 改手動 getNext 逐頁
    let paginatorServed = false;
    const paginator = {
      getNext: jest.fn(async () => {
        if (paginatorServed) return [];
        paginatorServed = true;
        return [{ tier: "1000" }, { tier: "2000" }];
      }),
    };

    class FakeApiOk {
      subscriptions = {
        getSubscriptions: jest
          .fn()
          .mockResolvedValue({ data: new Array(100).fill({ tier: "1000" }), cursor: "c1" }),
        getSubscriptionsPaginated: jest.fn().mockReturnValue(paginator),
      };
    }

    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApiOk });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });

    const result = await service["sync"].fetchSubscriptionsWithTwurple("bp", {
      id: "token-p",
      accessToken: "a",
      refreshToken: "r",
    });
    expect(result.total).toBe(2);

    class FakeApiErr {
      subscriptions = {
        getSubscriptions: jest.fn().mockRejectedValue({ statusCode: 403, message: "forbidden" }),
        getSubscriptionsPaginated: jest.fn(),
      };
    }
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApiErr });

    await expect(
      service["sync"].fetchSubscriptionsWithTwurple("bp2", {
        id: "token-p2",
        accessToken: "a",
        refreshToken: "r",
      })
    ).rejects.toThrow("Permission denied - requires Affiliate/Partner status");

    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("timer callback calls cleanupTwurpleClients", () => {
    jest.useFakeTimers();
    const local = new RevenueService();
    const cleanupSpy = jest.spyOn(local["twurple"], "cleanupTwurpleClients");

    jest.advanceTimersByTime(5 * 60 * 1000 + 10);

    expect(cleanupSpy).toHaveBeenCalled();
    const timer = local["twurple"].twurpleCleanupTimer;
    if (timer) clearInterval(timer);
    jest.useRealTimers();
  });

  it("cleanupTwurpleClients hits empty-oldest break branch", () => {
    service["twurple"].twurpleClients = new Map();
    service["twurple"].twurpleClientMaxEntries = -1;

    expect(() => service["twurple"].cleanupTwurpleClients(Date.now())).not.toThrow();
  });

  it("fetchSubscriptionsWithTwurple drops old cached client when token changes", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    class FakeAuth {
      onRefresh = jest.fn();
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }
    class FakeApi {
      subscriptions = {
        getSubscriptions: jest.fn().mockResolvedValue({ data: [{ tier: "1000" }] }),
        getSubscriptionsPaginated: jest.fn(),
      };
    }

    service["twurple"].twurpleClients.set(
      "bc",
      fake({
        authProvider: {},
        apiClient: {},
        tokenId: "old-token",
        lastUsedAt: Date.now(),
      })
    );
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });

    await service["sync"].fetchSubscriptionsWithTwurple("bc", {
      id: "new-token",
      accessToken: "a",
      refreshToken: "r",
    });

    expect(service["twurple"].twurpleClients.get("bc")!.tokenId).toBe("new-token");
    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("fetchSubscriptionsWithTwurple records refresh-save failure", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    let refreshCb:
      | ((
          uid: string,
          token: { accessToken: string; refreshToken?: string; expiresIn?: number }
        ) => Promise<void>)
      | undefined;
    class FakeAuth {
      onRefresh = jest.fn((cb: NonNullable<typeof refreshCb>) => {
        refreshCb = cb;
      });
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }
    class FakeApi {
      subscriptions = {
        getSubscriptions: jest.fn().mockResolvedValue({ data: [{ tier: "1000" }] }),
        getSubscriptionsPaginated: jest.fn(),
      };
    }
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: "r",
    });
    (prisma.twitchToken.updateMany as jest.Mock).mockRejectedValue(new Error("save failed"));

    await service["sync"].fetchSubscriptionsWithTwurple("bx", {
      id: "token-x",
      accessToken: "a",
      refreshToken: "r",
    });
    void refreshCb?.("u", { accessToken: "new", refreshToken: "new-r", expiresIn: 10 });
    await new Promise((resolve) => setImmediate(resolve));

    expect(logger.error).toHaveBeenCalledWith(
      "RevenueService",
      "刷新後 Token 寫入 DB 失敗",
      expect.any(Error)
    );

    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("fetchSubscriptionsWithTwurple handles tier3 and sync timeout in paginator", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    class FakeAuth {
      onRefresh = jest.fn();
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }
    let served3000 = false;
    const paginator = {
      getNext: jest.fn(async () => {
        if (served3000) return [];
        served3000 = true;
        return [{ tier: "3000" }];
      }),
    };
    class FakeApi {
      subscriptions = {
        getSubscriptions: jest
          .fn()
          .mockResolvedValue({ data: new Array(100).fill({ tier: "1000" }), cursor: "c1" }),
        getSubscriptionsPaginated: jest.fn().mockReturnValue(paginator),
      };
    }
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });

    const nowSpy = jest.spyOn(Date, "now");
    nowSpy
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(99999999);

    await expect(
      service["sync"].fetchSubscriptionsWithTwurple("bt", {
        id: "token-t",
        accessToken: "a",
        refreshToken: "r",
      })
    ).rejects.toThrow("SYNC_TIMEOUT");

    nowSpy.mockRestore();
    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("fetchSubscriptionsWithTwurple rethrows non-permission API errors", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    class FakeAuth {
      onRefresh = jest.fn();
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }
    class FakeApi {
      subscriptions = {
        getSubscriptions: jest.fn().mockRejectedValue({ statusCode: 500, message: "boom" }),
        getSubscriptionsPaginated: jest.fn(),
      };
    }
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });

    await expect(
      service["sync"].fetchSubscriptionsWithTwurple("be", {
        id: "token-e",
        accessToken: "a",
        refreshToken: "r",
      })
    ).rejects.toEqual(expect.objectContaining({ statusCode: 500 }));

    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("fetchSubscriptionsWithTwurple throws when subscriber count exceeds limit", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    class FakeAuth {
      onRefresh = jest.fn();
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }

    let servedLimit = false;
    const paginator = {
      getNext: jest.fn(async () => {
        if (servedLimit) return [];
        servedLimit = true;
        return new Array(5001).fill({ tier: "1000" });
      }),
    };

    class FakeApi {
      subscriptions = {
        getSubscriptions: jest
          .fn()
          .mockResolvedValue({ data: new Array(100).fill({ tier: "1000" }), cursor: "c1" }),
        getSubscriptionsPaginated: jest.fn().mockReturnValue(paginator),
      };
    }

    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });

    await expect(
      service["sync"].fetchSubscriptionsWithTwurple("bl", {
        id: "token-l",
        accessToken: "a",
        refreshToken: "r",
      })
    ).rejects.toThrow("SUBSCRIPTION_LIMIT_EXCEEDED");

    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  // interval 合法性改由 env-schema 保證（非法退預設），呼叫端守衛移除，
  // 這裡改驗證設定值原樣傳給 setInterval 且缺 unref 不 throw。
  it("startTwurpleCleanupTimer uses configured interval and handles missing unref", () => {
    const timerObj = {} as NodeJS.Timeout;
    const setIntervalSpy = jest
      .spyOn(global, "setInterval")
      .mockReturnValue(timerObj as unknown as ReturnType<typeof setInterval>);

    service["twurple"].twurpleCleanupTimer = null;
    service["twurple"].twurpleCleanupIntervalMs = 12345;

    service["twurple"].startTwurpleCleanupTimer();

    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 12345);
    setIntervalSpy.mockRestore();
  });

  // 接線測試：三個 env 各設不同值，欄位不可對調 key。
  it("reads twurple cache settings from env on construction", () => {
    const keys = [
      "REVENUE_TWURPLE_CLIENT_TTL_MS",
      "REVENUE_TWURPLE_CLIENT_MAX_ENTRIES",
      "REVENUE_TWURPLE_CLIENT_CLEANUP_INTERVAL_MS",
    ] as const;
    const prev = keys.map((key) => process.env[key]);
    process.env.REVENUE_TWURPLE_CLIENT_TTL_MS = "111000";
    process.env.REVENUE_TWURPLE_CLIENT_MAX_ENTRIES = "42";
    process.env.REVENUE_TWURPLE_CLIENT_CLEANUP_INTERVAL_MS = "222000";
    try {
      const local = new RevenueService();
      expect(local["twurple"].twurpleClientTtlMs).toBe(111000);
      expect(local["twurple"].twurpleClientMaxEntries).toBe(42);
      expect(local["twurple"].twurpleCleanupIntervalMs).toBe(222000);
      const timer = local["twurple"].twurpleCleanupTimer;
      if (timer) clearInterval(timer);
    } finally {
      keys.forEach((key, i) => {
        if (prev[i] === undefined) delete process.env[key];
        else process.env[key] = prev[i];
      });
    }
  });

  it("cleanupTwurpleClients supports default now argument", () => {
    expect(() => service["twurple"].cleanupTwurpleClients()).not.toThrow();
  });

  it("maxDateKey returns first arg when it is greater", () => {
    expect(maxDateKey("2025-12-31", "2025-01-01")).toBe("2025-12-31");
  });

  it("withRevenueQueryTimeout handles undefined timer handle", async () => {
    const timeoutSpy = jest
      .spyOn(global, "setTimeout")
      .mockReturnValue(undefined as unknown as NodeJS.Timeout);

    const result = await withRevenueQueryTimeout(async () => "ok", 10);

    expect(result).toBe("ok");
    timeoutSpy.mockRestore();
  });

  it("withBitsDailyAggRefreshLock handles replaced lock entry", async () => {
    await service["bitsAgg"].withBitsDailyAggRefreshLock("lk", async () => {
      service["bitsAgg"].bitsDailyAggRefreshLocks.set("lk", Promise.resolve());
    });

    expect(service["bitsAgg"].bitsDailyAggRefreshLocks.get("lk")).toBeDefined();
    service["bitsAgg"].bitsDailyAggRefreshLocks.delete("lk");
  });

  // holder 卡死時 lease 120 秒釋放鎖丟 QUERY_TIMEOUT，
  // waiter 才進得來；isExpired 讓被放棄 operation 停止 retry。
  it("withBitsDailyAggRefreshLock lease releases stuck holder and waiter proceeds (ZL)", async () => {
    jest.useFakeTimers();
    try {
      let holderExpired: (() => boolean) | undefined;
      const holder = service["bitsAgg"].withBitsDailyAggRefreshLock(
        "lk-lease",
        (isExpired: () => boolean) => {
          holderExpired = isExpired;
          return new Promise<void>(() => {});
        }
      );
      const holderAssertion = expect(holder).rejects.toThrow("QUERY_TIMEOUT");
      const waiterOp = jest.fn().mockResolvedValue(undefined);
      const waiter = service["bitsAgg"].withBitsDailyAggRefreshLock("lk-lease", waiterOp);
      await jest.advanceTimersByTimeAsync(0);
      expect(holderExpired?.()).toBe(false);

      await jest.advanceTimersByTimeAsync(120 * 1000 - 1);
      expect(waiterOp).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await holderAssertion;
      await waiter;
      expect(holderExpired?.()).toBe(true);
      expect(waiterOp).toHaveBeenCalledTimes(1);
      expect(service["bitsAgg"].bitsDailyAggRefreshLocks.has("lk-lease")).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(
        "RevenueService",
        expect.stringContaining("lease expired")
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it("refreshBitsDailyAgg stops retrying after lease expiry (ZL)", async () => {
    (prisma.$transaction as jest.Mock).mockRejectedValue(new Error("db down"));
    await expect(
      service["bitsAgg"].refreshBitsDailyAgg("streamer-1", "2025-01-01", () => true)
    ).rejects.toThrow("db down");
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it("ensureBitsDailyAggFresh skips bootstrap refresh when bootstrap cache hits", async () => {
    (cacheManager.getOrSetWithTags as jest.Mock).mockImplementation(
      async (key: string, resolver: () => Promise<unknown>) =>
        key.includes("bits_daily_agg_bootstrap") ? true : resolver()
    );
    spyOnPrivate<RevenueBitsDailyAgg["getLatestBitsDailyAggDateKey"]>(
      service["bitsAgg"],
      "getLatestBitsDailyAggDateKey"
    ).mockResolvedValue(null);
    const refreshSpy = spyOnPrivate<RevenueBitsDailyAgg["refreshBitsDailyAgg"]>(
      service["bitsAgg"],
      "refreshBitsDailyAgg"
    ).mockResolvedValue(undefined);

    await service["bitsAgg"].ensureBitsDailyAggFresh("streamer-1", "2025-01-01");

    expect(refreshSpy).toHaveBeenCalledTimes(1);
  });

  it("fetchSubscriptionsWithTwurple refresh callback handles missing optional fields", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    let refreshCb:
      | ((
          uid: string,
          token: { accessToken: string; refreshToken?: string; expiresIn?: number }
        ) => Promise<void>)
      | undefined;
    class FakeAuth {
      onRefresh = jest.fn((cb: NonNullable<typeof refreshCb>) => {
        refreshCb = cb;
      });
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }
    class FakeApi {
      subscriptions = {
        getSubscriptions: jest.fn().mockResolvedValue({ data: [{ tier: "1000" }] }),
        getSubscriptionsPaginated: jest.fn(),
      };
    }
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });
    (prisma.twitchToken.updateMany as jest.Mock).mockResolvedValue({ count: 1 });

    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: "r",
    });
    await service["sync"].fetchSubscriptionsWithTwurple("bo", {
      id: "token-o",
      accessToken: "a",
      refreshToken: "r",
    });
    void refreshCb?.("u", { accessToken: "new-only" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(prisma.twitchToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // revenue 落庫補齊 status/failureCount/lastValidatedAt
        data: expect.objectContaining({
          expiresAt: null,
          status: "active",
          failureCount: 0,
          lastValidatedAt: expect.any(Date),
        }),
      })
    );

    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("fetchSubscriptionsWithTwurple handles refresh save error", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    let refreshCb:
      | ((
          uid: string,
          token: { accessToken: string; refreshToken?: string; expiresIn?: number }
        ) => Promise<void>)
      | undefined;
    class FakeAuth {
      onRefresh = jest.fn((cb: NonNullable<typeof refreshCb>) => {
        refreshCb = cb;
      });
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }
    class FakeApi {
      subscriptions = {
        getSubscriptions: jest.fn().mockResolvedValue({ data: [{ tier: "1000" }] }),
        getSubscriptionsPaginated: jest.fn(),
      };
    }
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });
    (prisma.twitchToken.findUnique as jest.Mock).mockResolvedValue({
      status: "active",
      refreshToken: "r",
    });
    (prisma.twitchToken.updateMany as jest.Mock).mockRejectedValue(new Error("save failed"));

    await service["sync"].fetchSubscriptionsWithTwurple("bs", {
      id: "token-s",
      accessToken: "a",
      refreshToken: "r",
    });
    void refreshCb?.("u", { accessToken: "x" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(logger.error).toHaveBeenCalledWith(
      "RevenueService",
      "刷新後 Token 寫入 DB 失敗",
      expect.any(Error)
    );

    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("fetchSubscriptionsWithTwurple first-page branch handles unknown tier", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    class FakeAuth {
      onRefresh = jest.fn();
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }
    class FakeApi {
      subscriptions = {
        getSubscriptions: jest.fn().mockResolvedValue({ data: [{ tier: "prime" }] }),
        getSubscriptionsPaginated: jest.fn(),
      };
    }
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });

    const result = await service["sync"].fetchSubscriptionsWithTwurple("bu", {
      id: "token-u",
      accessToken: "a",
      refreshToken: "r",
    });

    expect(result).toEqual({ total: 1, tier1: 0, tier2: 0, tier3: 0 });
    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("fetchSubscriptionsWithTwurple paginator branch handles unknown tier", async () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;
    process.env.TWITCH_CLIENT_ID = "cid";
    process.env.TWITCH_CLIENT_SECRET = "sec";

    class FakeAuth {
      onRefresh = jest.fn();
      addUserForToken = jest.fn().mockResolvedValue(undefined);
    }
    let servedUnknown = false;
    const paginator = {
      getNext: jest.fn(async () => {
        if (servedUnknown) return [];
        servedUnknown = true;
        return [{ tier: "unknown" }];
      }),
    };
    class FakeApi {
      subscriptions = {
        getSubscriptions: jest
          .fn()
          .mockResolvedValue({ data: new Array(100).fill({ tier: "1000" }), cursor: "c1" }),
        getSubscriptionsPaginated: jest.fn().mockReturnValue(paginator),
      };
    }
    (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
    (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });

    const result = await service["sync"].fetchSubscriptionsWithTwurple("bv", {
      id: "token-v",
      accessToken: "a",
      refreshToken: "r",
    });

    expect(result).toEqual({ total: 1, tier1: 0, tier2: 0, tier3: 0 });
    process.env.TWITCH_CLIENT_ID = prevId;
    process.env.TWITCH_CLIENT_SECRET = prevSecret;
  });

  it("getSubscriptionStats uses default days argument", async () => {
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
    await service.getSubscriptionStats("streamer-1");
    expect(prisma.$queryRaw).toHaveBeenCalled();
  });

  it("getBitsStats uses default days argument", async () => {
    spyOnPrivate<RevenueBitsDailyAgg["ensureBitsDailyAggFresh"]>(
      service["bitsAgg"],
      "ensureBitsDailyAggFresh"
    ).mockResolvedValue(undefined);
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
    await service.getBitsStats("streamer-1");
    expect(prisma.$queryRaw).toHaveBeenCalled();
  });

  it("getRevenueOverview handles missing snapshot and bits rows", async () => {
    jest.useFakeTimers({
      now: new Date("2026-04-01T00:30:00.000Z"),
      doNotFake: ["setTimeout", "clearTimeout"],
    });
    spyOnPrivate<RevenueBitsDailyAgg["ensureBitsDailyAggFresh"]>(
      service["bitsAgg"],
      "ensureBitsDailyAggFresh"
    ).mockResolvedValue(undefined);
    (prisma.subscriptionSnapshot.findFirst as jest.Mock).mockResolvedValue(null);
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);

    const data = await service.getRevenueOverview("streamer-1");
    jest.useRealTimers();

    expect(data).toEqual({
      // 從未同步：0 是佔位，由 hasSnapshot 標示
      subscriptions: {
        hasSnapshot: false,
        current: 0,
        estimatedMonthlyRevenue: 0,
        tier1: 0,
        tier2: 0,
        tier3: 0,
      },
      bits: {
        totalBits: 0,
        estimatedRevenue: 0,
        eventCount: 0,
      },
      totalEstimatedRevenue: 0,
      // 本月無快照：無法折算回 null、不拿過期費率外推，總額僅 Bits
      monthToDate: {
        startDate: "2026-04-01",
        endDate: "2026-04-01",
        days: 1,
        snapshotDays: 0,
        subscriptionRevenue: null,
        totalRevenue: 0,
      },
    });
  });

  it("getRevenueOverview monthToDate 折算邊界：1/31、2/28、NULL 金額當 0", async () => {
    spyOnPrivate<RevenueBitsDailyAgg["ensureBitsDailyAggFresh"]>(
      service["bitsAgg"],
      "ensureBitsDailyAggFresh"
    ).mockResolvedValue(undefined);
    (prisma.subscriptionSnapshot.findFirst as jest.Mock).mockResolvedValue({
      totalSubscribers: 10,
      estimatedRevenue: 30,
      tier1Count: 10,
      tier2Count: 0,
      tier3Count: 0,
    });
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([
      { totalBits: BigInt(0), eventCount: BigInt(0) },
    ]);
    const cases: Array<[string, Array<{ estimatedRevenue: number | null }>, number, number]> = [
      // [凍結日期, 本月快照, days, 預期折算]：分母固定 30 不封頂
      ["2026-01-31T12:00:00.000Z", [{ estimatedRevenue: 30 }], 31, 31],
      ["2026-02-28T12:00:00.000Z", [{ estimatedRevenue: 30 }], 28, 28],
      // NULL 當 0 進平均（不用 _avg 略過）：(0+60)/2=30，×15/30=15
      ["2026-03-15T12:00:00.000Z", [{ estimatedRevenue: null }, { estimatedRevenue: 60 }], 15, 15],
    ];
    for (const [now, snapshots, days, expected] of cases) {
      jest.useFakeTimers({ now: new Date(now), doNotFake: ["setTimeout", "clearTimeout"] });
      (prisma.subscriptionSnapshot.findMany as jest.Mock).mockResolvedValue(snapshots);
      const data = await service.getRevenueOverview("streamer-1");
      jest.useRealTimers();
      expect(data.monthToDate.days).toBe(days);
      expect(data.monthToDate.subscriptionRevenue).toBe(expected);
      expect(data.monthToDate.totalRevenue).toBe(expected);
    }
  });

  it("getTopSupporters uses default limit argument", async () => {
    (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
    const rows = await service.getTopSupporters("streamer-1");
    expect(rows).toEqual([]);
    expect(cacheManager.getOrSetWithTags).toHaveBeenCalledWith(
      "revenue:streamer-1:top-supporters:10:30d",
      expect.any(Function),
      180,
      ["streamer:streamer-1", "revenue:top-supporters"],
      expect.objectContaining({ schema: expect.anything() })
    );
  });

  it("getRevenueOverview rethrows unexpected errors", async () => {
    spyOnPrivate<RevenueBitsDailyAgg["ensureBitsDailyAggFresh"]>(
      service["bitsAgg"],
      "ensureBitsDailyAggFresh"
    ).mockResolvedValue(undefined);
    (withRevenueQueryTimeout as jest.Mock).mockRejectedValueOnce(new Error("unexpected"));

    await expect(service.getRevenueOverview("streamer-1")).rejects.toThrow("unexpected");
  });

  // fetchSubscriptionsWithTwurple 拆分前的行為鎖定（env 順序、
  // addUserForToken 分類、外層 catch 分類、本人排除、型別化錯誤）
  describe("fetchSubscriptionsWithTwurple 分類與計數鎖定 (XR)", () => {
    const prevId = process.env.TWITCH_CLIENT_ID;
    const prevSecret = process.env.TWITCH_CLIENT_SECRET;

    beforeEach(() => {
      process.env.TWITCH_CLIENT_ID = "cid";
      process.env.TWITCH_CLIENT_SECRET = "secret";
    });

    afterEach(() => {
      process.env.TWITCH_CLIENT_ID = prevId;
      process.env.TWITCH_CLIENT_SECRET = prevSecret;
    });

    const token = { id: "token-xr", accessToken: "a", refreshToken: "r" };

    function mockTwurple(
      addUserForToken: jest.Mock,
      subscriptions: Record<string, jest.Mock>
    ): void {
      class FakeAuth {
        onRefresh = jest.fn();
        addUserForToken = addUserForToken;
      }
      class FakeApi {
        subscriptions = subscriptions;
      }
      (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: FakeApi });
      (importTwurpleAuth as jest.Mock).mockResolvedValue({ RefreshingAuthProvider: FakeAuth });
    }

    const okAddUser = () => jest.fn().mockResolvedValue(undefined);
    const okSubscriptions = () => ({
      getSubscriptions: jest.fn().mockResolvedValue({ data: [{ userId: "u1", tier: "1000" }] }),
      getSubscriptionsPaginated: jest.fn(),
    });

    it("env 缺失時即使快取有可用 client 仍丟錯且不打 API", async () => {
      const getSubscriptions = jest.fn().mockResolvedValue({ data: [] });
      service["twurple"].twurpleClients.set(
        "b-env",
        fake({
          authProvider: {},
          apiClient: {
            subscriptions: { getSubscriptions, getSubscriptionsPaginated: jest.fn() },
          } as never,
          tokenId: token.id,
          lastUsedAt: Date.now(),
        })
      );
      (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: class {} });
      process.env.TWITCH_CLIENT_ID = "";

      await expect(service["sync"].fetchSubscriptionsWithTwurple("b-env", token)).rejects.toThrow(
        "Missing TWITCH_CLIENT_ID or TWITCH_CLIENT_SECRET"
      );
      expect(getSubscriptions).not.toHaveBeenCalled();
    });

    it.each([400, 401])(
      "addUserForToken 回 %i 轉 TwitchReauthRequiredError 且不留快取",
      async (statusCode) => {
        mockTwurple(
          jest.fn().mockRejectedValue({ statusCode, message: "nope" }),
          okSubscriptions()
        );

        const error = await service["sync"]
          .fetchSubscriptionsWithTwurple("b-add", token)
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(TwitchReauthRequiredError);
        expect((error as TwitchReauthRequiredError).retryable).toBe(false);
        expect((error as Error).message).toBe(
          "Token invalid or missing required scope - please re-login"
        );
        expect(service["twurple"].twurpleClients.has("b-add")).toBe(false);
      }
    );

    it("addUserForToken 回 403 轉 TwitchPermissionDeniedError 且不留快取", async () => {
      mockTwurple(
        jest.fn().mockRejectedValue({ statusCode: 403, message: "nope" }),
        okSubscriptions()
      );

      await expect(
        service["sync"].fetchSubscriptionsWithTwurple("b-add403", token)
      ).rejects.toBeInstanceOf(TwitchPermissionDeniedError);
      expect(service["twurple"].twurpleClients.has("b-add403")).toBe(false);
    });

    it("addUserForToken 逾時原樣拋 TimeoutError", async () => {
      const timeout = new TimeoutError("Revenue addUserForToken timed out", 15000);
      mockTwurple(jest.fn().mockRejectedValue(timeout), okSubscriptions());

      await expect(
        service["sync"].fetchSubscriptionsWithTwurple("b-add-timeout", token)
      ).rejects.toBe(timeout);
      expect(service["twurple"].twurpleClients.has("b-add-timeout")).toBe(false);
    });

    it("addUserForToken 其他錯誤經 redactSecrets 包裝", async () => {
      mockTwurple(
        jest.fn().mockRejectedValue(new Error("boom client_secret=leak")),
        okSubscriptions()
      );

      await expect(
        service["sync"].fetchSubscriptionsWithTwurple("b-add-err", token)
      ).rejects.toThrow("boom client_secret=leak");
      expect(redactSecrets).toHaveBeenCalledWith("boom client_secret=leak");
      expect(service["twurple"].twurpleClients.has("b-add-err")).toBe(false);
    });

    it.each([
      [401, "Token invalid or missing required scope - please re-login"],
      [400, "Token refresh failed - please re-login"],
    ])("抓訂閱回 %i 轉 TwitchReauthRequiredError 並刪快取", async (statusCode, message) => {
      mockTwurple(okAddUser(), {
        getSubscriptions: jest.fn().mockRejectedValue({ statusCode, message: "api fail" }),
        getSubscriptionsPaginated: jest.fn(),
      });

      const error = await service["sync"]
        .fetchSubscriptionsWithTwurple("b-fetch", token)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TwitchReauthRequiredError);
      expect((error as Error).message).toBe(message);
      expect(service["twurple"].twurpleClients.has("b-fetch")).toBe(false);
    });

    it("抓訂閱回 403 轉 TwitchPermissionDeniedError 並刪快取", async () => {
      mockTwurple(okAddUser(), {
        getSubscriptions: jest.fn().mockRejectedValue({ statusCode: 403, message: "forbidden" }),
        getSubscriptionsPaginated: jest.fn(),
      });

      await expect(
        service["sync"].fetchSubscriptionsWithTwurple("b-fetch403", token)
      ).rejects.toBeInstanceOf(TwitchPermissionDeniedError);
      expect(service["twurple"].twurpleClients.has("b-fetch403")).toBe(false);
    });

    it("抓訂閱一般 Error 經 redactSecrets 包裝並刪快取", async () => {
      mockTwurple(okAddUser(), {
        getSubscriptions: jest.fn().mockRejectedValue(new Error("net fail token=leak")),
        getSubscriptionsPaginated: jest.fn(),
      });

      await expect(
        service["sync"].fetchSubscriptionsWithTwurple("b-fetch-err", token)
      ).rejects.toThrow("net fail token=leak");
      expect(redactSecrets).toHaveBeenCalledWith("net fail token=leak");
      expect(service["twurple"].twurpleClients.has("b-fetch-err")).toBe(false);
    });

    it("第一頁排除實況主本人", async () => {
      mockTwurple(okAddUser(), {
        getSubscriptions: jest.fn().mockResolvedValue({
          data: [
            { userId: "b-self", tier: "1000" },
            { userId: "u1", tier: "2000" },
          ],
        }),
        getSubscriptionsPaginated: jest.fn(),
      });

      await expect(service["sync"].fetchSubscriptionsWithTwurple("b-self", token)).resolves.toEqual(
        {
          total: 1,
          tier1: 0,
          tier2: 1,
          tier3: 0,
        }
      );
    });

    it("paginator 多頁累計並排除實況主本人", async () => {
      const pages = [
        [
          { userId: "b-pages", tier: "3000" },
          { userId: "u1", tier: "1000" },
        ],
        [{ userId: "u2", tier: "3000" }],
        [],
      ];
      mockTwurple(okAddUser(), {
        getSubscriptions: jest
          .fn()
          .mockResolvedValue({ data: new Array(100).fill({ tier: "1000" }), cursor: "c1" }),
        getSubscriptionsPaginated: jest.fn().mockReturnValue({
          getNext: jest.fn(async () => pages.shift() ?? []),
        }),
      });

      await expect(
        service["sync"].fetchSubscriptionsWithTwurple("b-pages", token)
      ).resolves.toEqual({
        total: 2,
        tier1: 1,
        tier2: 0,
        tier3: 1,
      });
    });

    it("剛好 5000 筆即丟 SubscriptionLimitExceededError 型別", async () => {
      let served = false;
      mockTwurple(okAddUser(), {
        getSubscriptions: jest
          .fn()
          .mockResolvedValue({ data: new Array(100).fill({ tier: "1000" }), cursor: "c1" }),
        getSubscriptionsPaginated: jest.fn().mockReturnValue({
          getNext: jest.fn(async () => {
            if (served) return [];
            served = true;
            return new Array(5000).fill({ tier: "1000" });
          }),
        }),
      });

      await expect(
        service["sync"].fetchSubscriptionsWithTwurple("b-limit", token)
      ).rejects.toBeInstanceOf(SubscriptionLimitExceededError);
    });

    it("paginator 超時丟 TimeoutError 型別（SYNC_TIMEOUT）", async () => {
      let served = false;
      mockTwurple(okAddUser(), {
        getSubscriptions: jest
          .fn()
          .mockResolvedValue({ data: new Array(100).fill({ tier: "1000" }), cursor: "c1" }),
        getSubscriptionsPaginated: jest.fn().mockReturnValue({
          getNext: jest.fn(async () => {
            if (served) return [];
            served = true;
            return [{ tier: "1000" }];
          }),
        }),
      });
      const nowSpy = jest.spyOn(Date, "now");
      nowSpy
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(0)
        .mockReturnValueOnce(99999999);

      const error = await service["sync"]
        .fetchSubscriptionsWithTwurple("b-sync-timeout", token)
        .catch((e: unknown) => e);
      nowSpy.mockRestore();
      expect(error).toBeInstanceOf(TimeoutError);
      expect((error as Error).message).toContain("SYNC_TIMEOUT");
    });

    it("重用快取 client 時更新 lastUsedAt", async () => {
      const before = Date.now() - 1000;
      service["twurple"].twurpleClients.set(
        "b-reuse",
        fake({
          authProvider: {},
          apiClient: { subscriptions: okSubscriptions() },
          tokenId: token.id,
          refreshFingerprint: "10f72e48396a885a228c624ef516f03862b343f587707fd9e87f7e678e31c826",
          lastUsedAt: before,
        })
      );
      (importTwurpleApi as jest.Mock).mockResolvedValue({ ApiClient: class {} });

      await service["sync"].fetchSubscriptionsWithTwurple("b-reuse", token);

      expect(service["twurple"].twurpleClients.get("b-reuse")!.lastUsedAt).toBeGreaterThan(before);
    });
  });
});
