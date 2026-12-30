import { prisma } from "../../../db/prisma";
import type { SubscriptionTrendResponse } from "../subscription-sync.service";

jest.mock("../../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    channel: {
      findFirst: jest.fn(),
    },
    subscriptionSnapshot: {
      count: jest.fn(),
    },
  },
}));

describe("SubscriptionSyncService", () => {
  let getSubscriptionTrend: (
    streamerId: string,
    range?: string
  ) => Promise<SubscriptionTrendResponse>;

  beforeEach(() => {
    jest.clearAllMocks();

    // Re-load module to ensure fresh mock usage and avoid singleton issues
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require("../subscription-sync.service");
      getSubscriptionTrend = mod.getSubscriptionTrend;
    });
  });

  describe("getSubscriptionTrend", () => {
    beforeEach(() => {
      // 唯一來源 subscription_snapshots，舊表 fallback 已移除
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
      (prisma.subscriptionSnapshot.count as jest.Mock).mockResolvedValue(0);
    });

    // cron 只寫 subscription_snapshots，趨勢要讀它
    it("reads subscription_snapshots (cron table) with UTC dates and LAG delta", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { snapshotDate: new Date("2026-12-01T00:00:00.000Z"), subsTotal: 10, subsDelta: null },
        { snapshotDate: new Date("2026-12-02T00:00:00.000Z"), subsTotal: 12, subsDelta: 2 },
        { snapshotDate: new Date("2026-12-04T00:00:00.000Z"), subsTotal: 9, subsDelta: null },
      ]);

      const res = await getSubscriptionTrend("s1", "30d");

      expect(res.data).toEqual([
        { date: "2026-12-01", subsTotal: 10, subsDelta: null },
        { date: "2026-12-02", subsTotal: 12, subsDelta: 2 },
        { date: "2026-12-04", subsTotal: 9, subsDelta: null },
      ]);
      expect(res.availableDays).toBe(3);

      const sql = ((prisma.$queryRaw as jest.Mock).mock.calls[0][0] as string[]).join("?");
      expect(sql).toContain("subscription_snapshots");
      expect(sql).toContain("LAG(");
      expect(sql).toContain('"totalSubscribers" AS "subsTotal"');
      // 第一個綁定參數是 streamerId
      expect((prisma.$queryRaw as jest.Mock).mock.calls[0][1]).toBe("s1");
    });

    it("returns empty when no snapshots exist (no legacy fallback, AEQ #57)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      const res = await getSubscriptionTrend("s1", "30d");
      expect(res.data).toEqual([]);
      expect(res.availableDays).toBe(0);
    });

    it("should default range to 30d when omitted", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });

      const res = await getSubscriptionTrend("s1");

      expect(res.range).toBe("30d");
      expect(res.availableDays).toBe(0);
    });

    it("should support 7d range", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      const today = new Date();
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { snapshotDate: today, subsTotal: 100, subsDelta: 1 },
      ]);

      const res = await getSubscriptionTrend("s1", "7d");

      expect(res.range).toBe("7d");
      expect(res.minDataDays).toBe(7);
      expect(res.availableDays).toBe(1);
    });

    // 只數所選期間的話，7 天範圍漏一天就不足 minDataDays，有數月資料
    // 也會提示資料不足
    it("counts accumulated days across all snapshots, not just the selected range", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.subscriptionSnapshot.count as jest.Mock).mockResolvedValue(120);
      (prisma.$queryRaw as jest.Mock).mockResolvedValue(
        [1, 2, 3, 5, 6, 7].map((day) => ({
          snapshotDate: new Date(Date.UTC(2026, 11, day)),
          subsTotal: 100 + day,
          subsDelta: null,
        }))
      );

      const res = await getSubscriptionTrend("s1", "7d");

      expect(res.availableDays).toBe(6);
      expect(res.currentDataDays).toBe(120);
      // 條件只能有 streamerId；加上日期條件就退回只數所選期間
      expect(prisma.subscriptionSnapshot.count).toHaveBeenCalledWith({
        where: { streamerId: "s1" },
      });
    });

    it("should support 90d range", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      const today = new Date();
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { snapshotDate: today, subsTotal: 100, subsDelta: null },
        { snapshotDate: today, subsTotal: 101, subsDelta: 1 },
      ]);

      const res = await getSubscriptionTrend("s1", "90d");

      expect(res.range).toBe("90d");
      expect(res.availableDays).toBe(2);
      expect(res.data[0]).toEqual(expect.objectContaining({ subsTotal: 100, subsDelta: null }));
    });

    it("should return empty if no channel", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue(null);
      const res = await getSubscriptionTrend("s1", "30d");
      expect(res.data).toHaveLength(0);
      expect(res.isEstimated).toBe(true);
    });

    it("should return aggregated data", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      const today = new Date();
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([
        { snapshotDate: today, subsTotal: 100, subsDelta: 5 },
      ]);

      const res = await getSubscriptionTrend("s1", "30d");
      expect(res.data).toHaveLength(1);
      expect(res.data[0]!.subsTotal).toBe(100);
    });
  });
});
