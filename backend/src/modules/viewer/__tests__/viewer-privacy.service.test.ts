/**
 * viewer-privacy.service 交易測試
 * 重點：runConsentTx 撞 P2002 時重跑整個 tx 一次、其他錯誤不重跑。
 */

jest.mock("../../../db/prisma", () => ({
  prisma: {
    $transaction: jest.fn(),
    viewerChannelMessage: { count: jest.fn(), groupBy: jest.fn(), findFirst: jest.fn() },
    viewerChannelMessageDailyAgg: { count: jest.fn() },
    userFollow: { count: jest.fn() },
  },
}));

jest.mock("../../../services/privacy-consent.service", () => ({
  CURRENT_CONSENT_VERSION: 2,
  DEFAULT_COLLECT_SETTINGS: {
    collectDailyWatchTime: true,
    collectWatchTimeDistribution: true,
    collectMonthlyAggregates: true,
    collectChatMessages: true,
    collectInteractions: true,
    collectInteractionFrequency: true,
    collectBadgeProgress: true,
    collectFootprintData: true,
    collectRankings: true,
    collectRadarAnalysis: true,
  },
  privacyConsentService: {
    updateConsent: jest.fn(),
  },
}));

import { prisma } from "../../../db/prisma";
import { privacyConsentService } from "../../../services/privacy-consent.service";
import {
  acceptAllConsentWithAudit,
  getViewerDataSummary,
  updateCollectionPausedWithAudit,
  updateConsentWithAudit,
} from "../viewer-privacy.service";

const mockTransaction = prisma.$transaction as jest.Mock;
const mockUpdateConsent = privacyConsentService.updateConsent as jest.Mock;

function makeTx() {
  return {
    privacyAuditLog: { create: jest.fn().mockResolvedValue({}) },
    viewer: {
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ consentedAt: new Date("2026-02-26T10:00:00.000Z") }),
    },
    viewerPrivacyConsent: {
      upsert: jest.fn().mockResolvedValue({ consentVersion: "v2.0" }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
}

describe("viewer-privacy.service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("updateConsentWithAudit 撞 P2002 時重跑整個 tx 一次後成功", async () => {
    const tx = makeTx();
    mockUpdateConsent.mockResolvedValue({ collectChatMessages: true });
    mockTransaction
      .mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) => {
        await fn(tx);
        throw Object.assign(new Error("unique violation"), { code: "P2002" });
      })
      .mockImplementationOnce((fn: (tx: unknown) => Promise<unknown>) => fn(tx));

    const result = await updateConsentWithAudit(
      "viewer-1",
      { collectChatMessages: true },
      { ipAddress: "127.0.0.1", userAgent: "jest" }
    );

    expect(result).toEqual({ collectChatMessages: true });
    expect(mockTransaction).toHaveBeenCalledTimes(2);
    // 整個 tx 重跑：同意更新與稽核各執行兩次（第一次隨 tx rollback）
    expect(mockUpdateConsent).toHaveBeenCalledTimes(2);
    expect(tx.privacyAuditLog.create).toHaveBeenCalledTimes(2);
    expect(tx.privacyAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        viewerId: "viewer-1",
        action: "consent_updated",
        ipAddress: "127.0.0.1",
        userAgent: "jest",
      }),
    });
  });

  it("非 P2002 錯誤不重跑，直接往上丟", async () => {
    mockTransaction.mockRejectedValue(
      Object.assign(new Error("connection lost"), { code: "P1001" })
    );

    await expect(
      updateConsentWithAudit("viewer-1", {}, { ipAddress: undefined, userAgent: undefined })
    ).rejects.toThrow("connection lost");
    expect(mockTransaction).toHaveBeenCalledTimes(1);
  });

  it("acceptAllConsentWithAudit 同 tx 寫同意、viewer 時間與稽核", async () => {
    const tx = makeTx();
    mockTransaction.mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn(tx));

    const result = await acceptAllConsentWithAudit("viewer-1", {
      ipAddress: undefined,
      userAgent: undefined,
    });

    expect(result).toEqual({ consentVersion: "v2.0" });
    // 接受全部覆寫十項全開並同步設定列版本/時間
    expect(tx.viewerPrivacyConsent.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { viewerId: "viewer-1" },
        update: expect.objectContaining({
          consentVersion: "v2.0",
          collectRankings: true,
          collectRadarAnalysis: true,
        }),
      })
    );
    // 條件式寫入：未達現行版才寫新同意時刻，匿名列不寫；
    // 設定列 consentGivenAt 同步 viewer 列的同意時刻。
    expect(tx.viewer.updateMany).toHaveBeenCalledWith({
      where: {
        id: "viewer-1",
        isAnonymized: false,
        OR: [{ consentedAt: null }, { consentVersion: null }, { consentVersion: { not: 2 } }],
      },
      data: { consentedAt: expect.any(Date), consentVersion: 2 },
    });
    expect(tx.viewerPrivacyConsent.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          consentGivenAt: new Date("2026-02-26T10:00:00.000Z"),
        }),
        update: expect.objectContaining({
          consentGivenAt: new Date("2026-02-26T10:00:00.000Z"),
        }),
      })
    );
    // 每日開關原本為關時先條件蓋章重開界線，再 upsert 全開
    expect(tx.viewerPrivacyConsent.updateMany).toHaveBeenCalledWith({
      where: { viewerId: "viewer-1", collectDailyWatchTime: false },
      data: { dailyWatchTimeResumedAt: expect.any(Date) },
    });
    expect(tx.privacyAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "consent_accepted" }),
    });
  });

  it("acceptAllConsentWithAudit 已是現行版同意時保留原同意時刻", async () => {
    const tx = makeTx();
    const consentedAt = new Date("2026-02-20T10:00:00.000Z");
    tx.viewer.findUniqueOrThrow.mockResolvedValue({ consentedAt });
    mockTransaction.mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn(tx));

    await acceptAllConsentWithAudit("viewer-1", {
      ipAddress: undefined,
      userAgent: undefined,
    });

    // 保留語意鎖在條件式寫入的 where；設定列時間同步保留值，
    // 不因重按接受全部推進收集界線。
    expect(tx.viewer.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ consentedAt: null }, { consentVersion: null }, { consentVersion: { not: 2 } }],
        }),
      })
    );
    expect(tx.viewerPrivacyConsent.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ consentGivenAt: consentedAt }),
      })
    );
  });

  it("updateCollectionPausedWithAudit 同 tx 寫旗標與稽核", async () => {
    const tx = makeTx();
    mockTransaction.mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn(tx));

    await updateCollectionPausedWithAudit("viewer-1", true, {
      ipAddress: "127.0.0.1",
      userAgent: "jest",
    });

    expect(tx.viewer.update).toHaveBeenCalledWith({
      where: { id: "viewer-1" },
      data: { collectionPaused: true },
    });
    expect(tx.privacyAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "collection_paused" }),
    });
    // 暫停不蓋章界線
    expect(tx.viewer.updateMany).not.toHaveBeenCalled();
  });

  it("updateCollectionPausedWithAudit 恢復時條件蓋章界線", async () => {
    const tx = makeTx();
    mockTransaction.mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn(tx));

    await updateCollectionPausedWithAudit("viewer-1", false, {
      ipAddress: undefined,
      userAgent: undefined,
    });

    // 只命中原本暫停的列：冪等重送恢復不推界線
    expect(tx.viewer.updateMany).toHaveBeenCalledWith({
      where: { id: "viewer-1", collectionPaused: true },
      data: { collectionResumedAt: expect.any(Date) },
    });
    expect(tx.viewer.update).toHaveBeenCalledWith({
      where: { id: "viewer-1" },
      data: { collectionPaused: false },
    });
    expect(tx.privacyAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "collection_resumed" }),
    });
  });
});

describe("getViewerDataSummary（ZX）", () => {
  const msgCount = prisma.viewerChannelMessage.count as jest.Mock;
  const aggCount = prisma.viewerChannelMessageDailyAgg.count as jest.Mock;
  const groupBy = prisma.viewerChannelMessage.groupBy as jest.Mock;
  const followCount = prisma.userFollow.count as jest.Mock;
  const findFirst = prisma.viewerChannelMessage.findFirst as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    msgCount.mockReset().mockResolvedValue(100);
    aggCount.mockReset().mockResolvedValue(10);
    // groupBy 是誘餌：追蹤 120、留言頻道 3，結果須為 120
    groupBy
      .mockReset()
      .mockResolvedValue([{ channelId: "c1" }, { channelId: "c2" }, { channelId: "c3" }]);
    followCount.mockReset().mockResolvedValue(120);
    findFirst.mockReset().mockImplementation(async (args: { orderBy: { timestamp: string } }) => ({
      timestamp:
        args.orderBy.timestamp === "asc"
          ? new Date("2025-01-02T03:04:05.000Z")
          : new Date("2026-06-07T08:09:10.000Z"),
    }));
  });

  it("五支循序查詢參數精確、回傳 response shape（Date 不轉 ISO）", async () => {
    const result = await getViewerDataSummary("viewer-1");

    expect(result).toEqual({
      totalMessages: 100,
      totalAggregations: 10,
      channelCount: 120,
      dateRange: {
        oldest: new Date("2025-01-02T03:04:05.000Z"),
        newest: new Date("2026-06-07T08:09:10.000Z"),
      },
    });
    expect(msgCount).toHaveBeenCalledWith({ where: { viewerId: "viewer-1" } });
    expect(aggCount).toHaveBeenCalledWith({ where: { viewerId: "viewer-1" } });
    expect(followCount).toHaveBeenCalledWith({
      where: { userId: "viewer-1", userType: "viewer" },
    });
    expect(groupBy).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenNthCalledWith(1, {
      where: { viewerId: "viewer-1" },
      orderBy: { timestamp: "asc" },
      select: { timestamp: true },
    });
    expect(findFirst).toHaveBeenNthCalledWith(2, {
      where: { viewerId: "viewer-1" },
      orderBy: { timestamp: "desc" },
      select: { timestamp: true },
    });
    // 不偷加 tx（privacy-full 的 $transaction 同物件 mock 抓不到，這裡鎖）
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("空資料 dateRange 兩欄為 null 不消失", async () => {
    msgCount.mockResolvedValue(0);
    aggCount.mockResolvedValue(0);
    followCount.mockResolvedValue(0);
    findFirst.mockResolvedValue(null);

    await expect(getViewerDataSummary("viewer-1")).resolves.toEqual({
      totalMessages: 0,
      totalAggregations: 0,
      channelCount: 0,
      dateRange: { oldest: null, newest: null },
    });
  });

  it("追蹤 120、訊息 0：channelCount 為 120、日期 null（AJO）", async () => {
    msgCount.mockResolvedValue(0);
    aggCount.mockResolvedValue(0);
    findFirst.mockResolvedValue(null);
    await expect(getViewerDataSummary("viewer-1")).resolves.toEqual({
      totalMessages: 0,
      totalAggregations: 0,
      channelCount: 120,
      dateRange: { oldest: null, newest: null },
    });
  });

  it("追蹤 0、訊息 100：channelCount 為 0，不退回留言頻道數（AJO）", async () => {
    followCount.mockResolvedValue(0);
    const result = await getViewerDataSummary("viewer-1");
    expect(result.channelCount).toBe(0);
    expect(groupBy).not.toHaveBeenCalled();
  });

  // 循序短路：第 n 支失敗後面的不發出（Promise.all 化會紅）
  it.each([1, 2, 3, 4])("第 %i 支查詢失敗時短路且原樣 throw", async (failAt) => {
    const dbError = new Error(`fail-${failAt}`);
    [msgCount, aggCount, followCount, findFirst]
      [failAt - 1]!.mockReset()
      .mockRejectedValue(dbError);

    await expect(getViewerDataSummary("viewer-1")).rejects.toBe(dbError);
    const issued = [msgCount, aggCount, followCount, findFirst].map((m) => m.mock.calls.length);
    expect(issued[failAt - 1]).toBe(1);
    expect(issued.slice(failAt)).toEqual(issued.slice(failAt).map(() => 0));
    if (failAt < 4) expect(findFirst).not.toHaveBeenCalled();
  });
});
