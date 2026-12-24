jest.mock("../../db/prisma", () => ({
  prisma: {
    viewerPrivacyConsent: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      upsert: jest.fn(),
    },
  },
}));

import { prisma } from "../../db/prisma";
import { PrivacyConsentService } from "../privacy-consent.service";

describe("PrivacyConsentService", () => {
  const viewerId = "viewer-1";
  let service: PrivacyConsentService;

  const consentRow = {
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
  } as any;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new PrivacyConsentService();
  });

  it("createDefaultConsent upserts without overwriting existing settings", async () => {
    (prisma.viewerPrivacyConsent.upsert as jest.Mock).mockResolvedValueOnce(consentRow);

    const result = await service.createDefaultConsent(viewerId);

    expect(result).toEqual(consentRow);
    expect(prisma.viewerPrivacyConsent.upsert).toHaveBeenCalledWith({
      where: { viewerId },
      create: { viewerId, consentVersion: "v1.0" },
      update: {},
    });
  });

  it("createDefaultConsent re-reads existing row on P2002 race", async () => {
    (prisma.viewerPrivacyConsent.upsert as jest.Mock).mockRejectedValueOnce({ code: "P2002" });
    (prisma.viewerPrivacyConsent.findUnique as jest.Mock).mockResolvedValueOnce(consentRow);

    await expect(service.createDefaultConsent(viewerId)).resolves.toEqual(consentRow);
  });

  // TZ：tx 內撞 P2002 直接拋出（交易已中止，同 tx 後備必 25P02），外層重跑整個 tx
  it("rethrows P2002 when called with a transaction client", async () => {
    const tx = {
      viewerPrivacyConsent: {
        upsert: jest.fn().mockRejectedValue({ code: "P2002" }),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    } as any;
    await expect(service.createDefaultConsent(viewerId, tx)).rejects.toEqual({ code: "P2002" });
    await expect(
      service.updateConsent(viewerId, { collectRankings: false }, tx)
    ).rejects.toEqual({ code: "P2002" });
    expect(tx.viewerPrivacyConsent.findUnique).not.toHaveBeenCalled();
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
