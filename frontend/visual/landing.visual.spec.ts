import { test, expect } from "@playwright/test";

/**
 * 首頁視覺回歸。
 * baseline 更新流程：Actions → quality-extras → Run workflow 勾
 * update_snapshots，下載 visual-baselines artifact 人工確認後提交，
 * 不要在本機 --update-snapshots 直接洗（字型環境與 CI 容器不同）。
 */
// 首頁有觀眾/實況主兩顆登入按鈕，只鎖觀眾登入避免 strict mode 命中兩顆。
const LOGIN_BUTTON_NAME = /觀眾登入|Viewer sign-in/i;

test.describe("首頁視覺回歸", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: "Unauthorized" }),
      });
    });
    await page.goto("/");
    // 等登入鈕出現（越過「載入中」穩定畫面）才截圖
    await expect(page.getByRole("button", { name: LOGIN_BUTTON_NAME })).toBeVisible();
  });

  test("未登入首頁截圖與 baseline 一致", async ({ page }) => {
    await expect(page).toHaveScreenshot("landing-unauthenticated.png", { fullPage: true });
  });

  test("負向案例：改色後截圖必須與 baseline 不同（門檻非假綠）", async ({ page }) => {
    await page.addStyleTag({ content: "body { background: #ff00ff !important; }" });
    await expect(page).not.toHaveScreenshot("landing-unauthenticated.png", { fullPage: true });
  });
});
