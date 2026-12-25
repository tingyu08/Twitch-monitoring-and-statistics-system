/**
 * WJ（TYP-4）：隱私端點回應守衛單元測試。
 * 守衛只驗 UI 依賴欄位；e2e mock 的子集形狀必須通過，
 * HTML/{} 等全錯形狀必須擋下。
 */
import {
  isConsentSettingsResponse,
  isDeleteAccountResponse,
  isDeletionStatusResponse,
  isExportJobCreateResponse,
  isExportJobStatusResponse,
  isHasConsentResponse,
} from "../privacy";

describe("privacy response guards", () => {
  it("consent settings: accepts full and e2e-subset shapes", () => {
    expect(
      isConsentSettingsResponse({
        success: true,
        hasConsent: true,
        settings: { collectDailyWatchTime: true, consentVersion: "2" },
        consentGivenAt: null,
      })
    ).toBe(true);
    // e2e/privacy.spec.ts 的 mock 形狀（settings 只有兩個 collect 鍵）
    expect(
      isConsentSettingsResponse({
        hasConsent: true,
        settings: { collectDailyWatchTime: true, collectChatMessages: true },
      })
    ).toBe(true);
  });

  it("consent settings: rejects HTML, missing settings, non-boolean collect", () => {
    expect(isConsentSettingsResponse("<html>")).toBe(false);
    expect(isConsentSettingsResponse({ hasConsent: true })).toBe(false);
    expect(
      isConsentSettingsResponse({
        hasConsent: true,
        settings: { collectChatMessages: "yes" },
      })
    ).toBe(false);
  });

  it("hasConsent subset guard only needs the boolean", () => {
    expect(isHasConsentResponse({ hasConsent: false })).toBe(true);
    expect(isHasConsentResponse({ hasConsent: "false" })).toBe(false);
    expect(isHasConsentResponse({})).toBe(false);
  });

  it("deletion status: minimal shape passes, wrong types fail", () => {
    expect(isDeletionStatusResponse({ hasPendingDeletion: false })).toBe(true);
    expect(
      isDeletionStatusResponse({
        hasPendingDeletion: true,
        status: "pending",
        remainingDays: 29,
        canCancel: true,
      })
    ).toBe(true);
    expect(isDeletionStatusResponse({ hasPendingDeletion: "no" })).toBe(false);
    expect(isDeletionStatusResponse({ hasPendingDeletion: true, remainingDays: "29" })).toBe(false);
  });

  it("export create/status guards", () => {
    expect(
      isExportJobCreateResponse({
        success: true,
        message: "ok",
        jobId: "job1",
        status: "pending",
        expiresAt: null,
      })
    ).toBe(true);
    expect(isExportJobCreateResponse({ success: true, status: "pending" })).toBe(false);

    expect(
      isExportJobStatusResponse({
        success: true,
        job: {
          id: "job1",
          status: "completed",
          createdAt: "2026-01-01T00:00:00Z",
          expiresAt: null,
          errorMessage: null,
          downloadReady: true,
        },
      })
    ).toBe(true);
    expect(isExportJobStatusResponse({ success: true, job: { status: "completed" } })).toBe(false);
  });

  it("delete account: only success===true is required", () => {
    expect(isDeleteAccountResponse({ success: true })).toBe(true);
    expect(
      isDeleteAccountResponse({
        success: true,
        message: "ok",
        scheduledAt: "2026-02-01T00:00:00Z",
        coolingPeriodDays: 30,
      })
    ).toBe(true);
    expect(isDeleteAccountResponse({ success: false })).toBe(false);
    expect(isDeleteAccountResponse({})).toBe(false);
  });
});
