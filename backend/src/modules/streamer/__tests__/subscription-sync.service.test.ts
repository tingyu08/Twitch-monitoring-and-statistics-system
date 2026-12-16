import { prisma } from "../../../db/prisma";
import { lockFollowOwnerEligible } from "../../../utils/viewer-eligibility";
import { TwitchOAuthClient } from "../../auth/twitch-oauth.client";
import type { SubscriptionTrendResponse } from "../subscription-sync.service";

// Auto-mock the client
jest.mock("../../auth/twitch-oauth.client");

// 第 6 輪審查 DW O2：服務不再容忍解密失敗，測試以 identity 解密模擬已加密 token
const mockDecryptToken = jest.fn((value: string) => value);
jest.mock("../../../utils/crypto.utils", () => ({
  decryptToken: (value: string) => mockDecryptToken(value),
}));

// 第 6 輪審查 KD：手動同步改 tx + 資格鎖，mock 補 $transaction（tx 即 prisma mock 本身）
// 與資格檢查（預設合格），否則 $transaction is not a function。
jest.mock("../../../utils/viewer-eligibility", () => ({
  ANONYMIZED_USER_ID_PREFIX: "DELETED_USER_",
  lockViewerEligible: jest.fn().mockResolvedValue(true),
  lockFollowOwnerEligible: jest.fn().mockResolvedValue(true),
}));

jest.mock("../../../db/prisma", () => {
  const prismaMock: Record<string, unknown> = {
    $queryRaw: jest.fn(),
    $transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>) =>
      callback(prismaMock)
    ),
    channel: {
      findFirst: jest.fn(),
    },
    twitchToken: {
      findFirst: jest.fn(),
    },
    channelDailyStat: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
    },
  };
  return { prisma: prismaMock };
});

describe("SubscriptionSyncService", () => {
  let syncSubscriptionSnapshot: (streamerId: string) => Promise<void>;
  let getSubscriptionTrend: (
    streamerId: string,
    range?: string
  ) => Promise<SubscriptionTrendResponse>;
  let mockGetBroadcasterSubscriptions: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();

    // Re-load module to ensure fresh mock usage and avoid singleton issues
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require("../subscription-sync.service");
      syncSubscriptionSnapshot = mod.syncSubscriptionSnapshot;
      getSubscriptionTrend = mod.getSubscriptionTrend;
    });

    const MockTwitchClient = TwitchOAuthClient as unknown as jest.Mock;
    if (MockTwitchClient.mock.instances.length > 0) {
      const instance = MockTwitchClient.mock.instances[MockTwitchClient.mock.instances.length - 1];
      mockGetBroadcasterSubscriptions = instance.getBroadcasterSubscriptions;
    }
  });

  describe("syncSubscriptionSnapshot", () => {
    it("should sync successfully", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({
        id: "c1",
        twitchChannelId: "t1",
      });
      (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue({
        accessToken: "at",
      });
      (prisma.channelDailyStat.findUnique as jest.Mock).mockResolvedValue(null);

      mockGetBroadcasterSubscriptions.mockResolvedValue({ total: 100 });

      await syncSubscriptionSnapshot("s1");

      expect(mockGetBroadcasterSubscriptions).toHaveBeenCalledWith("t1", "at");
      expect(prisma.channelDailyStat.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ subsTotal: 100 }),
        })
      );
    });

    // 第 6 輪審查 KD/KU：刪帳後資格不合格，手動同步不回寫訂閱數
    it("skips upsert when streamer is no longer eligible (KD)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({
        id: "c1",
        twitchChannelId: "t1",
      });
      (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue({
        accessToken: "at",
      });
      (prisma.channelDailyStat.findUnique as jest.Mock).mockResolvedValue(null);
      mockGetBroadcasterSubscriptions.mockResolvedValue({ total: 100 });
      (lockFollowOwnerEligible as jest.Mock).mockResolvedValueOnce(false);

      await syncSubscriptionSnapshot("s1");

      expect(prisma.channelDailyStat.upsert).not.toHaveBeenCalled();
    });

    it("should calculate subsDelta from yesterday stats", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({
        id: "c1",
        twitchChannelId: "t1",
      });
      (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue({ accessToken: "at" });
      (prisma.channelDailyStat.findUnique as jest.Mock).mockResolvedValue({ subsTotal: 95 });
      mockGetBroadcasterSubscriptions.mockResolvedValue({ total: 100 });

      await syncSubscriptionSnapshot("s1");

      expect(prisma.channelDailyStat.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ subsDelta: 5 }),
          create: expect.objectContaining({ subsDelta: 5 }),
        })
      );
    });

    it("treats yesterday subsTotal=0 as a real baseline (BM N4)", async () => {
      // 第 6 輪審查 BM：0 是合法快照，delta 應為 current - 0，不是 null
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({
        id: "c1",
        twitchChannelId: "t1",
      });
      (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue({ accessToken: "at" });
      (prisma.channelDailyStat.findUnique as jest.Mock).mockResolvedValue({ subsTotal: 0 });
      mockGetBroadcasterSubscriptions.mockResolvedValue({ total: 7 });

      await syncSubscriptionSnapshot("s1");

      expect(prisma.channelDailyStat.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({ subsDelta: 7 }),
          create: expect.objectContaining({ subsDelta: 7 }),
        })
      );
    });

    it("keeps subsDelta null when yesterday has no snapshot (BM N4)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({
        id: "c1",
        twitchChannelId: "t1",
      });
      (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue({ accessToken: "at" });
      (prisma.channelDailyStat.findUnique as jest.Mock).mockResolvedValue({ subsTotal: null });
      mockGetBroadcasterSubscriptions.mockResolvedValue({ total: 7 });

      await syncSubscriptionSnapshot("s1");

      expect(prisma.channelDailyStat.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ subsDelta: null }),
        })
      );
    });

    it("should throw if channel not found", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue(null);
      await expect(syncSubscriptionSnapshot("s1")).rejects.toThrow("No channel found");
    });

    it("should throw if no Twitch token found (line 51)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({
        id: "c1",
        twitchChannelId: "t1",
      });
      (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue(null);

      await expect(syncSubscriptionSnapshot("s1")).rejects.toThrow(
        "No Twitch token found for streamer ID: s1"
      );
    });

    // 第 6 輪審查 DW O2：解密失敗不得拿密文當 Bearer 打 Twitch
    it("throws a configuration error and never calls Twitch when decryption fails", async () => {
      mockDecryptToken.mockImplementationOnce(() => {
        throw new Error("Token decryption failed");
      });
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({
        id: "c1",
        twitchChannelId: "t1",
      });
      (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue({
        accessToken: "ciphertext",
      });

      await expect(syncSubscriptionSnapshot("s1")).rejects.toThrow(
        /decryption failed.*VIEWER_TOKEN_ENCRYPTION_KEY/
      );
      expect(mockGetBroadcasterSubscriptions).not.toHaveBeenCalled();
    });

    it("only picks active streamer tokens, newest first (L5)", async () => {
      (prisma.channel.findFirst as jest.Mock).mockResolvedValue({
        id: "c1",
        twitchChannelId: "t1",
      });
      (prisma.twitchToken.findFirst as jest.Mock).mockResolvedValue({
        accessToken: "at",
      });
      (prisma.channelDailyStat.findUnique as jest.Mock).mockResolvedValue(null);
      mockGetBroadcasterSubscriptions.mockResolvedValue({ total: 100 });

      await syncSubscriptionSnapshot("s1");

      expect(prisma.twitchToken.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            ownerType: "streamer",
            streamerId: "s1",
            status: "active",
          }),
          orderBy: { updatedAt: "desc" },
        })
      );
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
      expect(res.data[0]).toEqual(
        expect.objectContaining({ subsTotal: 100, subsDelta: null })
      );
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
