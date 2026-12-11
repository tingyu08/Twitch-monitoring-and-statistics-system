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

  it("checkConsent returns true by default when consent is missing", async () => {
    (prisma.viewerPrivacyConsent.findUnique as jest.Mock).mockResolvedValueOnce(null);

    await expect(service.checkConsent(viewerId, "chatMessages")).resolves.toBe(true);
  });

  it("checkConsent returns mapped field value when consent exists", async () => {
    (prisma.viewerPrivacyConsent.findUnique as jest.Mock).mockResolvedValueOnce(consentRow);

    await expect(service.checkConsent(viewerId, "chatMessages")).resolves.toBe(false);
    await expect(service.checkConsent(viewerId, "dailyWatchTime")).resolves.toBe(true);
  });

  it("checkConsentBatch returns defaults when consent is missing", async () => {
    (prisma.viewerPrivacyConsent.findUnique as jest.Mock).mockResolvedValueOnce(null);

    const result = await service.checkConsentBatch(viewerId, ["chatMessages", "rankings"]);

    expect(result).toEqual({
      chatMessages: true,
      rankings: true,
    });
  });

  it("checkConsentBatch maps consent fields per category", async () => {
    (prisma.viewerPrivacyConsent.findUnique as jest.Mock).mockResolvedValueOnce(consentRow);

    const result = await service.checkConsentBatch(viewerId, [
      "chatMessages",
      "rankings",
      "radarAnalysis",
    ]);

    expect(result).toEqual({
      chatMessages: false,
      rankings: true,
      radarAnalysis: false,
    });
  });

  it("getAllConsentStatus returns all-enabled defaults when missing", async () => {
    (prisma.viewerPrivacyConsent.findUnique as jest.Mock).mockResolvedValueOnce(null);

    const result = await service.getAllConsentStatus(viewerId);

    expect(result).toEqual({
      consentVersion: "v1.0",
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
