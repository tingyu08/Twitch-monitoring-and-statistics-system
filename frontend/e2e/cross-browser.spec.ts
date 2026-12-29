import { test, expect, type Page } from "@playwright/test";

import type { components } from "../src/lib/api/openapi-types";

// API mock 綁 OpenAPI 合約型別（比照 viewer-auth），後端改合約
// 重新產生 openapi-types 後編譯期就爆，不靠 e2e 假綠。
type Schemas = components["schemas"];

// 增加測試超時時間，應對冷啟動（本 spec 在 CI 字母序靠前，常是
// 第一個打到 streamer/viewer 路由觸發 dev 冷編譯的 spec，本機實測
// 冷編譯可超過 60 秒；拉長的是等待上限，不是放寬斷言）
test.setTimeout(120000);

// 首頁有觀眾/實況主兩顆登入按鈕，只鎖觀眾登入避免 strict mode 命中兩顆。
const LOGIN_BUTTON_NAME = /觀眾登入|Viewer sign-in/i;

// avatarUrl 必須用 next.config.mjs images 白名單內的網域
// （static-cdn.jtvnw.net），example.com 會讓 next/image 在 dev 直接 throw、
// 整頁崩潰。真實 /api/auth/me 同時帶 streamerId 與 viewerId，一併比照。
const MOCK_STREAMER = {
  streamerId: "mock_streamer_id",
  viewerId: "mock_viewer_id",
  twitchUserId: "mock_twitch_id",
  role: "streamer",
  displayName: "TestStreamer",
  avatarUrl: "https://static-cdn.jtvnw.net/user-default-pictures-uv/placeholder.png",
  channelUrl: "https://twitch.tv/teststreamer",
  consentedAt: null,
  consentVersion: null,
  grantedScopes: null,
} satisfies Schemas["AuthMeResponse"];

const MOCK_VIEWER = {
  viewerId: "mock_viewer_id",
  twitchUserId: "mock_twitch_id",
  role: "viewer",
  displayName: "TestViewer",
  avatarUrl: "https://static-cdn.jtvnw.net/user-default-pictures-uv/placeholder.png",
  consentedAt: "2026-01-01T00:00:00.000Z",
  consentVersion: 2,
  grantedScopes: null,
} satisfies Schemas["AuthMeResponse"];

// 所有 mock 都要帶 contentType application/json。缺了會被 httpClient
// 判為非 JSON 成功回應、合成 502，auth 變成暫時性錯誤重試，儀表板卡在
// 載入 spinner（Grid 測試原本失敗的根因）。route 後註冊者優先，
// 故先註冊 /me/** 兜底、再註冊具體端點覆蓋。
async function mockStreamerDashboard(page: Page): Promise<string[]> {
  const unexpected: string[] = [];
  // 兜底：bootstrap 成功後 summary/time-series/heatmap/subscription-trend
  // 30 秒內不重抓；打到這裡代表 mock 缺端點或降級路徑被觸發，回 500
  // 並記錄網址供斷言，不用 {} 假裝成功（game-stats 拿到 {} 會崩潰、
  // summary 拿到 {} 會渲染 undefined 卡片假綠）。
  await page.route("**/api/streamer/me/**", async (route) => {
    unexpected.push(route.request().url());
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        error: "Unexpected streamer endpoint in cross-browser mock",
        code: "INTERNAL_ERROR",
      } satisfies Schemas["Error"]),
    });
  });
  // GameStatsChart 自行抓 game-stats（不在 bootstrap 內），空陣列是合法空狀態
  await page.route("**/api/streamer/me/game-stats**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([] satisfies Schemas["GameStats"][]),
    })
  );
  // 首次載入的 bootstrap BFF（形狀比照 dashboard-charts.spec.ts，固定值）
  await page.route("**/api/streamer/dashboard**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        summary: {
          range: "30d",
          totalStreamHours: 120.5,
          totalStreamSessions: 45,
          avgStreamDurationMinutes: 161,
          isEstimated: false,
        } satisfies Schemas["StreamerSummary"],
        timeSeries: {
          range: "30d",
          granularity: "day",
          data: Array.from({ length: 7 }, (_, i) => ({
            date: `2026-01-0${i + 1}`,
            totalHours: 4 + i,
            sessionCount: 1,
          })),
        } satisfies Schemas["TimeSeriesResponse"],
        heatmap: {
          range: "30d",
          data: Array.from({ length: 168 }, (_, i) => ({
            dayOfWeek: Math.floor(i / 24),
            hour: i % 24,
            value: (i % 5) * 0.5,
          })),
        } satisfies Schemas["HeatmapResponse"],
        subscriptionTrend: {
          range: "30d",
          data: Array.from({ length: 7 }, (_, i) => ({
            date: `2026-01-0${i + 1}`,
            subsTotal: 100 + i,
            subsDelta: 1,
          })),
          hasExactData: false,
          isEstimated: true,
          estimateSource: "daily_snapshot",
          minDataDays: 7,
          currentDataDays: 7,
          availableDays: 7,
        } satisfies Schemas["SubscriptionTrendResponse"],
      }),
    })
  );
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(MOCK_STREAMER),
    })
  );
  return unexpected;
}

async function mockViewerDashboard(page: Page): Promise<void> {
  await page.route("**/api/viewer/channels", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([] satisfies Schemas["FollowedChannel"][]),
    })
  );
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(MOCK_VIEWER),
    })
  );
}

async function mockLoggedOut(page: Page): Promise<void> {
  await page.route("**/api/auth/me", (route) =>
    route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({
        error: "Unauthorized",
        code: "UNAUTHORIZED",
      } satisfies Schemas["Error"]),
    })
  );
}

test.describe("跨瀏覽器兼容性測試", () => {
  // 移除 beforeAll 預熱——webServer 就緒檢查已編譯過 /，預熱還會打
  // 未 mock 的 /api/auth/me，且 catch 攔不住 hook 逾時。

  test.describe("首頁渲染", () => {
    test.beforeEach(async ({ page }) => {
      await mockLoggedOut(page);
    });

    test("應該正確載入首頁", async ({ page, browserName }) => {
      await page.goto("/");
      await page.waitForLoadState("domcontentloaded");
      const title = await page.title();
      expect(title).toBeTruthy();
      console.log(`[${browserName}] 首頁載入成功，標題: ${title}`);
    });

    test("應該顯示主要導航元素", async ({ page, browserName }) => {
      await page.goto("/");
      // 使用 toBeVisible 自動等待，避免 Loading 狀態導致失敗
      const authButton = page.locator('button, a[href*="auth"], a[href*="login"]').first();
      await expect(authButton).toBeVisible();
      console.log(`[${browserName}] 導航元素檢查通過`);
    });
  });

  test.describe("儀表板頁面", () => {
    test("實況主儀表板應該正確載入", async ({ page, browserName }) => {
      const unexpected = await mockStreamerDashboard(page);
      await page.goto("/dashboard/streamer");
      // 原本等 main 其實是等 error.tsx 的 main（假綠），改等
      // dashboard-container 與 summary 真資料。已補 main 地標，但載入
      // 分支與 error.tsx 也有 main，仍須先等真資料再驗地標唯一。
      await expect(page.getByTestId("dashboard-container")).toBeVisible({ timeout: 15000 });
      await expect(page.getByTestId("summary-section")).toContainText("120.5", {
        timeout: 10000,
      });
      // 唯一 main 含標題、唯一 banner（DashboardHeader 在 main 外）
      await expect(page.getByRole("main")).toHaveCount(1);
      await expect(page.getByRole("main").getByTestId("dashboard-title")).toBeVisible();
      await expect(page.getByRole("banner")).toHaveCount(1);
      expect(page.url()).toContain("/dashboard/streamer");
      expect(unexpected).toEqual([]);
      console.log(`[${browserName}] 實況主儀表板頁面載入成功 (Mocked)`);
    });

    test("觀眾儀表板應該正確載入", async ({ page, browserName }) => {
      await mockViewerDashboard(page);
      await page.goto("/dashboard/viewer");
      // viewer 頁載入中/錯誤分支也有 <main>，改等真內容標題
      await expect(page.getByText("追蹤、看過或留言過的頻道")).toBeVisible({ timeout: 15000 });
      // 唯一 main、唯一 banner（DashboardHeader 在 main 外）
      await expect(page.getByRole("main")).toHaveCount(1);
      await expect(page.getByRole("banner")).toHaveCount(1);
      expect(page.url()).toContain("/dashboard/viewer");
      console.log(`[${browserName}] 觀眾儀表板頁面載入成功 (Mocked)`);
    });
  });

  test.describe("CSS 樣式兼容性", () => {
    test.beforeEach(async ({ page }) => {
      await mockLoggedOut(page);
    });
    test("Flexbox 佈局應該正常運作", async ({ page, browserName }) => {
      await page.goto("/");
      await expect(page.getByRole("button", { name: LOGIN_BUTTON_NAME })).toBeVisible({
        timeout: 15000,
      });
      // 恆真斷言改真斷言；poll 等 React 渲染完成
      await expect.poll(() => page.locator('[class*="flex"]').count()).toBeGreaterThan(0);
      console.log(`[${browserName}] Flexbox 檢查通過`);
    });

    test("Grid 佈局應該正常運作", async ({ page, browserName }) => {
      const unexpected = await mockStreamerDashboard(page);
      await page.goto("/dashboard/streamer");
      // 骨架屏本身也是 grid，先等 summary 真資料渲染，再驗該 grid
      // 的 computed display 與欄數（1280px 視窗 md:grid-cols-3），
      // 只數 class 測不到 CSS 相容性。
      const summarySection = page.getByTestId("summary-section");
      await expect(summarySection).toContainText("120.5", { timeout: 15000 });
      const grid = summarySection.locator('[class*="grid"]').first();
      await expect(grid).toBeVisible();
      const gridStyle = await grid.evaluate((el) => {
        const style = getComputedStyle(el);
        return { display: style.display, columns: style.gridTemplateColumns.split(" ").length };
      });
      expect(gridStyle.display).toBe("grid");
      expect(gridStyle.columns).toBe(3);
      expect(unexpected).toEqual([]);
      console.log(`[${browserName}] Grid 檢查通過`);
    });

    test("動畫效果應該正常運作", async ({ page, browserName }) => {
      await page.goto("/");
      await expect(page.getByRole("button", { name: LOGIN_BUTTON_NAME })).toBeVisible({
        timeout: 15000,
      });
      await expect
        .poll(() => page.locator('[class*="transition"], [class*="animate"]').count())
        .toBeGreaterThan(0);
      console.log(`[${browserName}] 動畫檢查通過`);
    });
  });

  test.describe("JavaScript 功能", () => {
    test("客戶端路由應該正常運作", async ({ page, browserName }) => {
      await mockStreamerDashboard(page);
      await page.route("**/api/viewer/channels", (route) =>
        route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify([] satisfies Schemas["FollowedChannel"][]),
        })
      );
      // 原本兩次 goto，且登入後首頁會 router.push 到 viewer 與
      // 第二次 goto 競態；改從 streamer 頁點「觀眾」切換鈕做真客戶端路由。
      await page.goto("/dashboard/streamer");
      await expect(page.getByTestId("dashboard-container")).toBeVisible({ timeout: 15000 });
      await page.getByRole("button", { name: "觀眾", exact: true }).first().click();
      // 客戶端導航不觸發 load 事件，waitForURL 預設 waitUntil load 會逾時
      await expect(page).toHaveURL(/\/dashboard\/viewer/, { timeout: 10000 });
      await expect(page.getByText("追蹤、看過或留言過的頻道")).toBeVisible({ timeout: 10000 });
      console.log(`[${browserName}] 路由導航: streamer -> viewer`);
    });

    test("事件處理應該正常運作", async ({ page, browserName }) => {
      await mockLoggedOut(page);
      await page.goto("/");
      const clickableElements = page.locator("button, a").first();
      await expect(clickableElements).toBeVisible();
      console.log(`[${browserName}] 可點擊元素存在且可見`);
    });
  });

  test.describe("可訪問性 (A11y)", () => {
    test.beforeEach(async ({ page }) => {
      await mockLoggedOut(page);
    });
    test("頁面應該有正確的語義結構", async ({ page, browserName }) => {
      await page.goto("/");

      const mainElement = page.locator('main, [role="main"]').first();
      await expect(mainElement).toBeVisible();

      const heading = page.locator("h1, h2, h3").first();
      await expect(heading).toBeVisible();

      console.log(`[${browserName}] 語義結構檢查通過`);
    });

    test("互動元素應該有適當的 ARIA 標籤", async ({ page, browserName }) => {
      await mockStreamerDashboard(page);
      await page.goto("/dashboard/streamer");
      // sonner Notifications 區塊每頁都有 aria，限定在儀表板容器內
      const container = page.getByTestId("dashboard-container");
      await expect(container).toBeVisible({ timeout: 15000 });
      await expect
        .poll(() => container.locator("[aria-label], [aria-labelledby], [role]").count())
        .toBeGreaterThan(0);
      console.log(`[${browserName}] ARIA 檢查通過`);
    });

    test("圖片應該有 alt 文字", async ({ page, browserName }) => {
      await mockStreamerDashboard(page);
      // 首頁沒有任何圖片，原本迴圈從未執行；改在儀表板驗頭像等圖片
      await page.goto("/dashboard/streamer");
      await expect(page.getByTestId("user-avatar")).toBeVisible({ timeout: 15000 });
      const images = page.locator("img");
      const imageCount = await images.count();
      expect(imageCount).toBeGreaterThan(0);
      // 每張圖都必須有 alt 屬性（裝飾圖可為空字串），缺 alt 即失敗
      for (let i = 0; i < imageCount; i++) {
        expect(await images.nth(i).getAttribute("alt")).not.toBeNull();
      }
      console.log(`[${browserName}] 發現 ${imageCount} 個圖片，皆有 alt`);
    });
  });

  test.describe("響應式設計", () => {
    test.beforeEach(async ({ page }) => {
      await mockLoggedOut(page);
    });

    // 先等登入鈕（真內容）再量捲動，避免量到載入畫面
    async function expectNoHorizontalScroll(page: Page): Promise<void> {
      await expect(page.getByRole("button", { name: LOGIN_BUTTON_NAME })).toBeVisible({
        timeout: 15000,
      });
      const hasHorizontalScroll = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 20
      );
      expect(hasHorizontalScroll).toBe(false);
    }

    test("應該在桌面視窗正常顯示", async ({ page, browserName }) => {
      await page.setViewportSize({ width: 1920, height: 1080 });
      await page.goto("/");
      await expectNoHorizontalScroll(page);
      console.log(`[${browserName}] 桌面視窗 (1920x1080) 載入成功`);
    });

    test("應該在平板視窗正常顯示", async ({ page, browserName }) => {
      await page.setViewportSize({ width: 768, height: 1024 });
      await page.goto("/");
      await expectNoHorizontalScroll(page);
      console.log(`[${browserName}] 平板視窗 (768x1024) 載入成功`);
    });

    test("應該在手機視窗正常顯示", async ({ page, browserName }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto("/");
      await expectNoHorizontalScroll(page);
      console.log(`[${browserName}] 手機視窗 (375x812) 載入成功`);
    });
  });
});
