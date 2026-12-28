jest.mock("../../db/prisma", () => ({
  prisma: {
    viewerPrivacyConsent: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      upsert: jest.fn(),
    },
  },
}));

import type { Prisma, ViewerPrivacyConsent } from "@prisma/client";

import { fake } from "../../../test-helpers/private-access";
import { prisma } from "../../db/prisma";
import { PrivacyConsentService } from "../privacy-consent.service";

describe("PrivacyConsentService", () => {
  const viewerId = "viewer-1";
  let service: PrivacyConsentService;

  const consentRow = fake<ViewerPrivacyConsent>({
    viewerId,
    consentVersion: "v1.0",
    collectDailyWatchTime: true,
    collectWatchTimeDistribution: false,
    collectMonthlyAggregates: true,
    collectChatMessages: false,
    collectInteractions: true,
    collectInteractionFrequency: false,
    collectBadgeProgress: true,
    collectFootprintData: false,
    collectRankings: true,
    collectRadarAnalysis: false,
    updatedAt: new Date("2026-02-26T10:00:00.000Z"),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PrivacyConsentService();
  });

  // tx 內撞 P2002 直接拋出（交易已中止，同 tx 後備必 25P02），外層重跑整個 tx
  it("rethrows P2002 when called with a transaction client", async () => {
    const tx = fake<Prisma.TransactionClient>({
      viewerPrivacyConsent: {
        upsert: jest.fn().mockRejectedValue({ code: "P2002" }),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    });
    await expect(service.updateConsent(viewerId, { collectRankings: false }, tx)).rejects.toEqual({
      code: "P2002",
    });
    expect(tx.viewerPrivacyConsent.update).not.toHaveBeenCalled();
  });

  it("getConsent proxies findUnique", async () => {
    (prisma.viewerPrivacyConsent.findUnique as jest.Mock).mockResolvedValueOnce(consentRow);

    const result = await service.getConsent(viewerId);

    expect(result).toEqual(consentRow);
    expect(prisma.viewerPrivacyConsent.findUnique).toHaveBeenCalledWith({ where: { viewerId } });
  });

  it("updateConsent upserts settings atomically", async () => {
    (prisma.viewerPrivacyConsent.upsert as jest.Mock).mockResolvedValueOnce({
      ...consentRow,
      collectChatMessages: true,
    });

    const result = await service.updateConsent(viewerId, { collectChatMessages: true });

    expect(result.collectChatMessages).toBe(true);
    expect(prisma.viewerPrivacyConsent.upsert).toHaveBeenCalledWith({
      where: { viewerId },
      create: { viewerId, consentVersion: "v1.0", collectChatMessages: true },
      update: { collectChatMessages: true },
    });
  });

  it("updateConsent falls back to update on P2002 race", async () => {
    (prisma.viewerPrivacyConsent.upsert as jest.Mock).mockRejectedValueOnce({ code: "P2002" });
    (prisma.viewerPrivacyConsent.update as jest.Mock).mockResolvedValueOnce({
      ...consentRow,
      collectRankings: false,
    });

    const result = await service.updateConsent(viewerId, { collectRankings: false });

    expect(result.collectRankings).toBe(false);
    expect(prisma.viewerPrivacyConsent.update).toHaveBeenCalledWith({
      where: { viewerId },
      data: { collectRankings: false },
    });
  });

  it("updateConsent 每日開關開時先條件蓋章界線，關時不蓋", async () => {
    (prisma.viewerPrivacyConsent.upsert as jest.Mock).mockResolvedValue(consentRow);

    await service.updateConsent(viewerId, { collectDailyWatchTime: true });
    expect(prisma.viewerPrivacyConsent.updateMany).toHaveBeenCalledWith({
      where: { viewerId, collectDailyWatchTime: false },
      data: { dailyWatchTimeResumedAt: expect.any(Date) },
    });

    (prisma.viewerPrivacyConsent.updateMany as jest.Mock).mockClear();
    await service.updateConsent(viewerId, { collectDailyWatchTime: false });
    expect(prisma.viewerPrivacyConsent.updateMany).not.toHaveBeenCalled();
  });

  it("getAllConsentStatus returns persisted consent values", async () => {
    (prisma.viewerPrivacyConsent.findUnique as jest.Mock).mockResolvedValueOnce(consentRow);

    const result = await service.getAllConsentStatus(viewerId);

    expect(result).toEqual({
      consentVersion: "v1.0",
      collectDailyWatchTime: true,
      collectWatchTimeDistribution: false,
      collectMonthlyAggregates: true,
      collectChatMessages: false,
      collectInteractions: true,
      collectInteractionFrequency: false,
      collectBadgeProgress: true,
      collectFootprintData: false,
      collectRankings: true,
      collectRadarAnalysis: false,
    });
  });
});
