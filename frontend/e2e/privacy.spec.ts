import { test, expect } from "@playwright/test";

import type { components } from "../src/lib/api/openapi-types";

// API mock 綁 OpenAPI 合約型別（比照 viewer-auth），後端改合約
// 重新產生 openapi-types 後編譯期就爆，不靠 e2e 假綠。
type Schemas = components["schemas"];

const consentRecord = {
  id: "consent1",
  viewerId: "v1",
  consentVersion: "1",
  consentGivenAt: "2025-01-01T00:00:00Z",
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
  updatedAt: "2025-01-01T00:00:00Z",
} satisfies Schemas["ConsentRecord"];

test.describe("Viewer Privacy Settings", () => {
  test.beforeEach(async ({ page }) => {
    // Mock authenticated viewer with consent
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          viewerId: "v1",
          twitchUserId: "t1",
          displayName: "TestViewer",
          avatarUrl: "https://static-cdn.jtvnw.net/jtv_user_pictures/test-avatar-70x70.png",
          role: "viewer",
          consentedAt: "2025-01-01T00:00:00Z",
          consentVersion: 2,
          grantedScopes: null,
        } satisfies Schemas["AuthMeResponse"]),
      });
    });

    // Mock summary
    await page.route("**/api/viewer/privacy/data-summary", async (route) => {
      await route.fulfill({
        json: {
          totalMessages: 100,
          totalAggregations: 50,
          channelCount: 3,
          dateRange: { oldest: "2024-01-01", newest: "2024-02-01" },
        } satisfies Schemas["DataSummaryResponse"],
      });
    });

    // Mock deletion status
    await page.route("**/api/viewer/privacy/deletion-status", async (route) => {
      await route.fulfill({
        json: { hasPendingDeletion: false } satisfies Schemas["DeletionStatusResponse"],
      });
    });

    // 暫停開關要等 privacy settings 載入成功才可用
    await page.route("**/api/viewer/privacy/settings", async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          json: {
            pauseCollection: false,
            consentGivenAt: null,
          } satisfies Schemas["PrivacySettingsResponse"],
        });
        return;
      }
      await route.fulfill({
        json: {
          success: true,
          message: "ok",
          pauseCollection: false,
        } satisfies Schemas["PrivacySettingsUpdateResponse"],
      });
    });

    // Mock preference status endpoints used by settings + consent banner
    // 之後的 GET 必須帶 settings 物件，否則同意開關視為載入失敗而停用
    await page.route("**/api/viewer/pref/status", async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          json: {
            success: true,
            hasConsent: true,
            consentGivenAt: "2025-01-01T00:00:00Z",
            settings: {
              consentVersion: "1",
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
            } satisfies Schemas["ConsentSettings"],
          } satisfies Schemas["ConsentSettingsResponse"],
        });
        return;
      }

      await route.fulfill({
        json: {
          success: true,
          message: "ok",
          settings: consentRecord,
        } satisfies Schemas["ConsentUpdateResponse"],
      });
    });

    await page.route("**/api/viewer/pref/opt-all", async (route) => {
      await route.fulfill({
        json: {
          success: true,
          message: "ok",
          consent: consentRecord,
        } satisfies Schemas["ConsentAcceptAllResponse"],
      });
    });

    await page.goto("/dashboard/viewer/settings");

    // Dismiss privacy banner if it overlays action buttons
    const acceptAllButton = page.getByRole("button", { name: "接受全部" });
    if (await acceptAllButton.isVisible().catch(() => false)) {
      await acceptAllButton.click();
    }
  });

  test("should display privacy settings sections", async ({ page }) => {
    // 不用 networkidle（會等未 mock 的 socket/頭像流量），
    // 靠 expect 自動等待；本支排第一可能遇冷啟動，首個斷言給 10 秒。
    // Verify Profile section
    await expect(page.getByText("個人資料")).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("Twitch ID: t1")).toBeVisible();

    // Verify Data Summary (Mocked to 100)
    await expect(page.getByText("100")).toBeVisible();
    await expect(page.getByText("訊息數（近 90 天）")).toBeVisible();
  });

  test("should toggle privacy switch", async ({ page }) => {
    // Wait for settings to load
    await expect(page.getByText("個人資料")).toBeVisible();

    // 第一個開關是 pauseCollection（走 privacy/settings），同意開關要挑
    // enforced 的 collectDailyWatchTime，才會 PATCH pref/status
    const switchButton = page.getByRole("switch", { name: "每日觀看時數統計" });
    await expect(switchButton).toBeVisible();
    await expect(switchButton).toBeEnabled();

    // Start waiting for request before clicking
    const requestPromise = page.waitForRequest(
      (request) => request.url().includes("/api/viewer/pref/status") && request.method() === "PATCH"
    );

    await switchButton.click();

    // Wait for the request to happen
    await requestPromise;
  });

  test("should handle export flow", async ({ page }) => {
    // 之後新建的 job 是 processing，前端輪詢 GET export/:jobId
    // 直到 completed 才顯示完成，mock 要一併提供狀態查詢
    await page.route("**/api/viewer/privacy/export/job1", async (route) => {
      await route.fulfill({
        json: {
          success: true,
          job: {
            id: "job1",
            status: "completed",
            createdAt: "2025-01-01T00:00:00.000Z",
            expiresAt: null,
            errorMessage: null,
            downloadReady: true,
          },
        } satisfies Schemas["ExportJobStatusResponse"],
      });
    });
    await page.route("**/api/viewer/privacy/export", async (route) => {
      await route.fulfill({
        json: {
          success: true,
          message: "ok",
          jobId: "job1",
          status: "processing",
          expiresAt: null,
        } satisfies Schemas["ExportJobCreateResponse"],
      });
    });

    await page.getByText("匯出我的資料").click(); // This is the title
    // The button says "📤 匯出資料"
    await page.getByRole("button", { name: "📤 匯出資料" }).click();

    // Verify request
    await expect(page.getByText("資料匯出完成！")).toBeVisible(); // Mocked success message
  });

  test("should handle account deletion flow", async ({ page }) => {
    await page.route("**/api/viewer/privacy/delete-account", async (route) => {
      await route.fulfill({
        json: {
          success: true,
          message: "ok",
          scheduledAt: new Date().toISOString(),
          coolingPeriodDays: 30,
        } satisfies Schemas["DeleteAccountResponse"],
      });
    });

    const deleteRequest = page.waitForRequest(
      (request) =>
        request.url().includes("/api/viewer/privacy/delete-account") && request.method() === "POST"
    );

    const acceptAllButton = page.getByRole("button", { name: "接受全部" });
    if (await acceptAllButton.isVisible().catch(() => false)) {
      await acceptAllButton.click();
      await expect(acceptAllButton).not.toBeVisible({ timeout: 3000 });
    }

    const deleteButton = page.getByRole("button", { name: /刪除帳號/ });
    await deleteButton.evaluate((el) => (el as HTMLButtonElement).click());

    const confirmButton = page.getByRole("button", { name: /確認刪除|確認/ });
    if (await confirmButton.isVisible().catch(() => false)) {
      await confirmButton.click();
    }

    await deleteRequest;

    // Expect status update
    await expect(page.getByText(/刪除請求已建立|已安排於/)).toBeVisible();
  });
});

// banner 掛在 [locale] layout 的 intl provider 內，
// hasConsent=false 時中英文路徑都必須看得到（provider 外會靜默消失）。
test.describe("Consent banner i18n (AET #72)", () => {
  for (const { locale, acceptLabel } of [
    { locale: "zh-TW", acceptLabel: "接受全部" },
    { locale: "en", acceptLabel: "Accept all" },
  ]) {
    test(`banner visible on /${locale} when consent not given`, async ({ page }) => {
      await page.route("**/api/viewer/pref/status", async (route) => {
        await route.fulfill({
          json: {
            success: true,
            hasConsent: false,
            consentGivenAt: null,
            settings: {
              consentVersion: "1",
              collectDailyWatchTime: false,
              collectWatchTimeDistribution: false,
              collectMonthlyAggregates: false,
              collectChatMessages: false,
              collectInteractions: false,
              collectInteractionFrequency: false,
              collectBadgeProgress: false,
              collectFootprintData: false,
              collectRankings: false,
              collectRadarAnalysis: false,
            } satisfies Schemas["ConsentSettings"],
          } satisfies Schemas["ConsentSettingsResponse"],
        });
      });
      await page.route("**/api/auth/me", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            viewerId: "v1",
            twitchUserId: "t1",
            displayName: "TestViewer",
            role: "viewer",
            consentedAt: null,
            consentVersion: null,
            grantedScopes: null,
          } satisfies Schemas["AuthMeResponse"]),
        });
      });

      await page.goto(`/${locale}/dashboard/viewer/settings`);
      await expect(page.getByRole("button", { name: acceptLabel })).toBeVisible({
        timeout: 10000,
      });
    });
  }
});
