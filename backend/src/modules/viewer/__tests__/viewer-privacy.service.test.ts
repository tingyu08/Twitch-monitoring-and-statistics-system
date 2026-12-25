/**
 * viewer-privacy.service 交易測試（WG / ARC-1）
 * 重點：runConsentTx 撞 P2002 時重跑整個 tx 一次、其他錯誤不重跑。
 */

jest.mock("../../../db/prisma", () => ({
  prisma: { $transaction: jest.fn() },
}));

jest.mock("../../../services/privacy-consent.service", () => ({
  privacyConsentService: {
    updateConsent: jest.fn(),
    createDefaultConsent: jest.fn(),
  },
}));

import { prisma } from "../../../db/prisma";
import { privacyConsentService } from "../../../services/privacy-consent.service";
import {
  acceptAllConsentWithAudit,
  updateCollectionPausedWithAudit,
  updateConsentWithAudit,
} from "../viewer-privacy.service";

const mockTransaction = prisma.$transaction as jest.Mock;
const mockUpdateConsent = privacyConsentService.updateConsent as jest.Mock;
const mockCreateDefaultConsent = privacyConsentService.createDefaultConsent as jest.Mock;

function makeTx() {
  return {
    privacyAuditLog: { create: jest.fn().mockResolvedValue({}) },
    viewer: { update: jest.fn().mockResolvedValue({}) },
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
    mockCreateDefaultConsent.mockResolvedValue({ consentVersion: 1 });
    mockTransaction.mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn(tx));

    const result = await acceptAllConsentWithAudit("viewer-1", {
      ipAddress: undefined,
      userAgent: undefined,
    });

    expect(result).toEqual({ consentVersion: 1 });
    expect(tx.viewer.update).toHaveBeenCalledWith({
      where: { id: "viewer-1" },
      data: { consentedAt: expect.any(Date), consentVersion: 1 },
    });
    expect(tx.privacyAuditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "consent_accepted" }),
    });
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
  });
});
