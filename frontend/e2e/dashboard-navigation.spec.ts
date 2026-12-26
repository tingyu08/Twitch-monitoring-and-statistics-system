import { test, expect } from "@playwright/test";

import type { components } from "../src/lib/api/openapi-types";

// AEZ：API mock 綁 OpenAPI 合約型別（比照 viewer-auth），後端改合約
// 重新產生 openapi-types 後編譯期就爆，不靠 e2e 假綠。
type Schemas = components["schemas"];

const HOME_URL_PATTERN = /\/(?:zh-TW|en)?\/?$/;

test.describe("Dashboard Navigation (with mocked auth)", () => {
  test.beforeEach(async ({ page, context }) => {
    // Mock authentication state
    // This sets cookies that simulate a logged-in user
    await context.addCookies([
      {
        name: "twitch-session",
        value: "mock-session-token",
        domain: "localhost",
        path: "/",
        httpOnly: true,
        secure: false,
        sameSite: "Lax",
      },
    ]);

    // Mock the /api/auth/me endpoint to return user data
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          streamerId: "test-streamer-123",
          twitchUserId: "test-twitch-id",
          displayName: "Test Streamer",
          avatarUrl: "https://static-cdn.jtvnw.net/user-default-pictures-uv/placeholder.png",
          channelUrl: "https://twitch.tv/teststreamer",
          role: "streamer",
          consentedAt: null,
          consentVersion: null,
        } satisfies Schemas["AuthMeResponse"]),
      });
    });

    // ACE：bootstrap 明確回 500 走降級路徑（各 query 自行重抓命中
    // 下方個別 mock）；不 mock 會打到真 Next route 再轉後端、結果
    // 不穩定，mock 200 則預填快取繞過個別 mock、掩蓋形狀錯誤。
    await page.route("**/api/streamer/dashboard**", async (route) => {
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({
          error: "Internal server error",
          code: "INTERNAL_ERROR",
        } satisfies Schemas["Error"]),
      });
    });

    // Mock streamer API endpoints to prevent 404s
    // ACE：三處 mock 原形狀過不了前端 validate 守衛（summary 欄位名
    // 全錯缺錨點、time-series/heatmap 回 [] 非物件），改合法形狀
    // 比照 dashboard-charts 同端點 mock 與 ABY 清理後合約（heatmap/
    // time-series 無 maxValue/minValue/isEstimated）。
    await page.route("**/api/streamer/me/summary**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          range: "30d",
          totalStreamHours: 120.5,
          totalStreamSessions: 45,
          avgStreamDurationMinutes: 161,
          isEstimated: false,
        } satisfies Schemas["StreamerSummary"]),
      });
    });

    await page.route("**/api/streamer/me/time-series**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          range: "30d",
          granularity: "day",
          data: [],
        } satisfies Schemas["TimeSeriesResponse"]),
      });
    });

    await page.route("**/api/streamer/me/heatmap**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          range: "30d",
          data: [],
        } satisfies Schemas["HeatmapResponse"]),
      });
    });

    // ACE：GameStatsChart 自行抓 game-stats（不在 bootstrap 內），
    // 空陣列是合法空狀態；未 mock 時該區為錯誤卡。
    await page.route("**/api/streamer/me/game-stats**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([] satisfies Schemas["GameStats"][]),
      });
    });

    await page.route("**/api/streamer/me/subscription-trend**", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          range: "30d",
          data: [],
          hasExactData: false,
          isEstimated: true,
          estimateSource: "daily_snapshot",
          minDataDays: 7,
          currentDataDays: 0,
          availableDays: 0,
        } satisfies Schemas["SubscriptionTrendResponse"]),
      });
    });
  });

  test("should load dashboard after authentication", async ({ page }) => {
    // ACE：冷編譯 + 下方三區正向斷言，拉長單案上限（比照 ABK）。
    // 不先等 auth/me 的 waitForResponse——goto 前就開始計 30 秒，
    // 冷編譯吃掉額度必逾時（ABK 已在 dashboard-charts 移除此寫法），
    // 改靠下方 expect 自動等待。
    test.setTimeout(120000);
    await page.goto("/dashboard/streamer");

    // VS：不用 networkidle（socket/輪詢讓網路永不 idle 會逾時），
    // 改靠下方 expect 自動等待目標元素出現（比照已通過五支 spec）。

    // Should be on dashboard, not redirected
    await expect(page).toHaveURL("/dashboard/streamer");

    // Should show dashboard content using data-testid
    await expect(page.getByTestId("dashboard-title")).toBeVisible({ timeout: 30000 });
    await expect(page.getByTestId("dashboard-title")).toHaveText("實況主儀表板");

    // ACE：正向斷言鎖 mock 合法形狀——此前三區 mock 過不了守衛走
    // 錯誤卡，本案仍綠（只驗標題）。summary 顯示 mock 數值、
    // time-series/heatmap 空 data 顯示空狀態文案。
    await expect(page.getByTestId("summary-section").getByText("120.5")).toBeVisible({
      timeout: 30000,
    });
    await expect(page.getByTestId("timeseries-section").getByText("暫無開台資料")).toBeVisible({
      timeout: 30000,
    });
    await expect(page.getByTestId("heatmap-section").getByText("暫無時段資料")).toBeVisible({
      timeout: 30000,
    });
  });

  test("should display user profile information", async ({ page }) => {
    // ACE：同第一案，不先等 auth/me（冷編譯逾時寫法），靠 expect 等待。
    test.setTimeout(120000);
    await page.goto("/dashboard/streamer");

    // VS：不用 networkidle，靠下方 expect 自動等待。

    // Should show username using data-testid
    await expect(page.getByTestId("user-greeting")).toBeVisible({ timeout: 30000 });
    await expect(page.getByTestId("user-greeting")).toContainText("Test Streamer");
  });

  test("should have working logout button", async ({ page }) => {
    // Mock logout endpoint before navigation
    await page.route("**/api/auth/logout", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ message: "Logged out" } satisfies Schemas["MessageResponse"]),
      });
    });

    // ACE：同第一案，不先等 auth/me（冷編譯逾時寫法），靠 expect 等待。
    test.setTimeout(120000);
    await page.goto("/dashboard/streamer");

    // Find and click logout button using data-testid (don't use networkidle)
    const logoutButton = page.getByTestId("logout-button");
    await expect(logoutButton).toBeVisible({ timeout: 30000 });

    await logoutButton.click();

    // Should redirect to home/login
    await page.waitForURL(HOME_URL_PATTERN, { timeout: 30000 }); // ACE：首頁冷編譯
  });
});
