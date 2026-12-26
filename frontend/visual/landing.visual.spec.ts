import { test, expect } from "@playwright/test";

/**
 * 首頁視覺回歸。baseline 以 CI 容器的結果為準；本機重產僅限與
 * CI 同版 Playwright、字型就緒後截圖，且必須人工看圖確認。
 * 更新程序見 docs/guides/ci-and-deployment-notes.md。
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
    // 中文字型在 hydration 後才動態載入，document.fonts.ready
    // 在字型宣告進來前就會完成，不能只等它；等到至少一個實際
    // 用到的切片 loaded 且無 error 才截圖，否則本機系統字型與
    // CI 備援字型的差異會被誤當成畫面漂移（或反過來掩蓋漂移）。
    // 不要求全部切片 loaded：沒用到的切片會停在 unloaded。
    await page.waitForFunction(() => {
      const faces = Array.from(document.fonts).filter(
        (face) => /noto.?sans.?tc/i.test(face.family) && !/fallback/i.test(face.family)
      );
      return (
        document.fonts.status === "loaded" &&
        faces.some((face) => face.status === "loaded") &&
        faces.every((face) => face.status !== "error")
      );
    });
  });

  test("未登入首頁截圖與 baseline 一致", async ({ page }) => {
    await expect(page).toHaveScreenshot("landing-unauthenticated.png", { fullPage: true });
  });

  test("負向案例：改色後截圖必須與 baseline 不同（門檻非假綠）", async ({ page }) => {
    await page.addStyleTag({ content: "body { background: #ff00ff !important; }" });
    await expect(page).not.toHaveScreenshot("landing-unauthenticated.png", { fullPage: true });
  });
});
