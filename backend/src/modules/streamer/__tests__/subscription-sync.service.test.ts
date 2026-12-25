import { prisma } from "../../../db/prisma";
import type { SubscriptionTrendResponse } from "../subscription-sync.service";

jest.mock("../../../db/prisma", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    channel: {
      findFirst: jest.fn(),
    },
    channelDailyStat: {
      findMany: jest.fn(),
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
      // 預設沒有 subscription_snapshots，走舊表 fallback（第 6 輪審查 BU）
      (prisma.$queryRaw as jest.Mock).mockResolvedValue([]);
    });

    // 第 6 輪審查 BU：cron 只寫 subscription_snapshots，趨勢要讀它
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
      expect(res.currentDataDays).toBe(3);
      expect(prisma.channelDailyStat.findMany).not.toHaveBeenCalled();

      const sql = ((prisma.$queryRaw as jest.Mock).mock.calls[0][0] as string[]).join("?");
      expect(sql).toContain("subscription_snapshots");
      expect(sql).toContain("LAG(");
      expect(sql).toContain('"totalSubscribers" AS "subsTotal"');
      // 第一個綁定參數是 streamerId
      expect((prisma.$queryRaw as jest.Mock).mock.calls[0][1]).toBe("s1");
    });

    it("falls back to legacy channel_daily_stats when no snapshots exist", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.channelDailyStat.findMany as jest.Mock).mockResolvedValue([
        { date: new Date("2026-12-01T00:00:00.000Z"), subsTotal: 5, subsDelta: 1 },
      ]);

      const res = await getSubscriptionTrend("s1", "30d");

      expect(res.data).toEqual([{ date: "2026-12-01", subsTotal: 5, subsDelta: 1 }]);
    });

    it("should default range to 30d when omitted", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      (prisma.channelDailyStat.findMany as jest.Mock).mockResolvedValue([]);

      const res = await getSubscriptionTrend("s1");

      expect(res.range).toBe("30d");
      expect(res.availableDays).toBe(0);
    });

    it("should support 7d range", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      const today = new Date();
      (prisma.channelDailyStat.findMany as jest.Mock).mockResolvedValue([
        { date: today, subsTotal: 100, subsDelta: 1 },
      ]);

      const res = await getSubscriptionTrend("s1", "7d");

      expect(res.range).toBe("7d");
      expect(res.minDataDays).toBe(7);
      expect(res.currentDataDays).toBe(1);
      expect(prisma.channelDailyStat.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ channelId: "c1" }) })
      );
    });

    it("should support 90d range", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({ id: "c1" });
      const today = new Date();
      (prisma.channelDailyStat.findMany as jest.Mock).mockResolvedValue([
        { date: today, subsTotal: 100, subsDelta: null },
        { date: today, subsTotal: 101, subsDelta: 1 },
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
      (prisma.channelDailyStat.findMany as jest.Mock).mockResolvedValue([
        { date: today, subsTotal: 100, subsDelta: 5 },
      ]);

      const res = await getSubscriptionTrend("s1", "30d");
      expect(res.data).toHaveLength(1);
      expect(res.data[0].subsTotal).toBe(100);
    });
  });
});
