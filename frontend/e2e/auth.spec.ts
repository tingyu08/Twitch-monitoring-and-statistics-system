import { test, expect } from "@playwright/test";

import type { components } from "../src/lib/api/openapi-types";

// AEZ：API mock 綁 OpenAPI 合約型別（比照 viewer-auth），後端改合約
// 重新產生 openapi-types 後編譯期就爆，不靠 e2e 假綠。
type Schemas = components["schemas"];

const HOME_URL_PATTERN = /\/(?:zh-TW|en)?\/?$/;
const LOGIN_BUTTON_NAME = /前往登入|登入|log\s?in|sign\s?in|twitch/i;

test.describe("Authentication Flow", () => {
  test.beforeEach(async ({ page }) => {
    // 第 6 輪審查 UJ：CI 後端是假網址，未 mock /api/auth/me 會 proxy 500、
    // 首頁不顯示登入鈕。先 mock 401 再進首頁。
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({
          error: "Unauthorized",
          code: "UNAUTHORIZED",
        } satisfies Schemas["Error"]),
      });
    });
    await page.goto("/");
  });

  test("should display login page for unauthenticated users", async ({ page }) => {
    // Check if we're on the locale home page
    await expect(page).toHaveURL(HOME_URL_PATTERN);

    // Verify single login button exists (unified login entry)
    const loginButton = page.getByRole("button", { name: LOGIN_BUTTON_NAME });
    await expect(loginButton).toBeVisible();
  });

  test("should have accessible login button", async ({ page }) => {
    // Ensure login button is keyboard accessible
    const loginButton = page.getByRole("button", { name: LOGIN_BUTTON_NAME });
    await expect(loginButton).toBeVisible();
    await expect(loginButton).toBeEnabled();

    // Test keyboard focus
    await loginButton.focus();
    await expect(loginButton).toBeFocused();
  });

  test("should show loading state during authentication", async ({ page }) => {
    // 第 6 輪審查 UJ：舊版點登入後 route.continue() 打假後端、斷言失敗又被
    // .catch 吞掉，等於沒測。改為延遲 /api/auth/me（後註冊的 route 優先），
    // 重新進首頁驗證 session 載入中的狀態，401 回來後登入鈕出現。
    await page.route("**/api/auth/me", async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({
          error: "Unauthorized",
          code: "UNAUTHORIZED",
        } satisfies Schemas["Error"]),
      });
    });

    await page.goto("/");
    await expect(page.getByText(/載入中|loading/i)).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole("button", { name: LOGIN_BUTTON_NAME })).toBeVisible({
      timeout: 10000,
    });
  });
});

test.describe("Protected Routes", () => {
  test("should redirect to login when accessing dashboard without auth", async ({ page }) => {
    // Mock /api/auth/me to return 401 Unauthorized
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({
          error: "Unauthorized",
          code: "UNAUTHORIZED",
        } satisfies Schemas["Error"]),
      });
    });

    // Try to access dashboard directly
    await page.goto("/dashboard/streamer");

    // Wait for either:
    // 1. The error message to appear briefly, OR
    // 2. Direct redirect to home page
    //
    // The dashboard shows "無法載入資料" for 2 seconds before redirecting.
    // Due to timing, we might catch the error message or the redirect.

    // Use Promise.race to check for either condition
    const errorMessageVisible = page.getByText("無法載入資料").first();
    const homePageVisible = page.getByRole("button", { name: LOGIN_BUTTON_NAME });

    // Wait for either the error message or the home page login button
    await expect(errorMessageVisible.or(homePageVisible)).toBeVisible({ timeout: 15000 });

    // Ultimately should end up on home page (with or without seeing error first)
    await page.waitForURL(HOME_URL_PATTERN, { timeout: 10000 });

    // Verify we're on the login page with unified login entry
    await expect(page.getByRole("button", { name: LOGIN_BUTTON_NAME })).toBeVisible();
  });
});
