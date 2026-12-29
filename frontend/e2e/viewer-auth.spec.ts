import { test, expect } from "@playwright/test";

import type { components } from "../src/lib/api/openapi-types";

const HOME_URL_PATTERN = /\/(?:zh-TW|en)?\/?$/;
// 首頁有觀眾/實況主兩顆登入按鈕，只鎖觀眾登入避免 strict mode 命中兩顆。
const LOGIN_BUTTON_NAME = /觀眾登入|Viewer sign-in/i;

/**
 * 所有 API mock 綁 OpenAPI 合約型別
 * （components["schemas"]，不用前端別名——別名多了 socket 專用
 * 選填欄位會放行合約外內容）。satisfies 擋缺必填與直接寫出的
 * 多餘欄位；後端改合約、重新產生 openapi-types 後，這裡編譯期
 * 就會爆，不再靠 e2e 假綠。舊 mock 缺 consentVersion、FollowedChannel
 * 多個必填欄位，還多帶合約外 isViewer。
 */
type Schemas = components["schemas"];

const unauthorizedError = {
  error: "Unauthorized",
  code: "UNAUTHORIZED",
} satisfies Schemas["Error"];

const loggedOutMessage = {
  message: "Logged out",
} satisfies Schemas["MessageResponse"];

const viewerWithoutConsent = {
  viewerId: "v1",
  twitchUserId: "t1",
  displayName: "TestViewer",
  avatarUrl: "https://static-cdn.jtvnw.net/jtv_user_pictures/test-avatar-70x70.png",
  role: "viewer",
  consentedAt: null,
  consentVersion: null,
  grantedScopes: null,
} satisfies Schemas["AuthMeResponse"];

const viewerWithConsent = {
  ...viewerWithoutConsent,
  consentedAt: "2025-01-01T00:00:00Z",
  consentVersion: 2,
} satisfies Schemas["AuthMeResponse"];

const streamerWithViewerAccess = {
  streamerId: "s1",
  viewerId: "v1",
  twitchUserId: "t1",
  displayName: "TestStreamer",
  avatarUrl: "https://static-cdn.jtvnw.net/jtv_user_pictures/test-avatar-70x70.png",
  channelUrl: "https://twitch.tv/teststreamer",
  role: "streamer",
  consentedAt: "2025-01-01T00:00:00Z",
  consentVersion: 2,
  grantedScopes: null,
} satisfies Schemas["AuthMeResponse"];

const shroudChannel = {
  id: "ch_1",
  channelName: "shroud",
  displayName: "Shroud",
  avatarUrl: "https://ui-avatars.com/api/?name=Shroud",
  category: "VALORANT",
  isLive: true,
  viewerCount: 1000,
  streamStartedAt: "2025-01-01T00:00:00Z",
  followedAt: "2025-01-01T00:00:00Z",
  tags: [],
  lastWatched: null,
  totalWatchMinutes: 210,
  messageCount: 12,
  isExternal: false,
} satisfies Schemas["FollowedChannel"];

const noChannels = [] satisfies Schemas["FollowedChannel"][];
const followedChannels = [shroudChannel] satisfies Schemas["FollowedChannel"][];

// /api/streamer/dashboard bootstrap 不在 OpenAPI 內，以各段合約型別組成
const streamerDashboardBootstrap = {
  summary: {
    range: "30d",
    totalStreamHours: 0,
    totalStreamSessions: 0,
    avgStreamDurationMinutes: 0,
    isEstimated: false,
  } satisfies Schemas["StreamerSummary"],
  timeSeries: {
    range: "30d",
    granularity: "day",
    data: [],
  } satisfies Schemas["TimeSeriesResponse"],
  heatmap: {
    range: "30d",
    data: [],
  } satisfies Schemas["HeatmapResponse"],
  subscriptionTrend: {
    range: "30d",
    data: [],
    hasExactData: false,
    isEstimated: false,
    estimateSource: "none",
    minDataDays: 0,
    currentDataDays: 0,
    availableDays: 0,
  } satisfies Schemas["SubscriptionTrendResponse"],
};

test.describe("Viewer Authentication Flow", () => {
  test.beforeEach(async ({ page }) => {
    // CI 後端是假網址，未 mock /api/auth/me 會 proxy 500、
    // 首頁不顯示登入鈕。先 mock 401 再進首頁。
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify(unauthorizedError),
      });
    });
    await page.goto("/");
  });

  test("should display unified login button on homepage", async ({ page }) => {
    // Single unified login entry (after login, users can switch between streamer/viewer dashboard)
    const loginButton = page.getByRole("button", { name: LOGIN_BUTTON_NAME });
    await expect(loginButton).toBeVisible({ timeout: 15000 });
    await expect(loginButton).toBeEnabled();
  });

  test("login button should be keyboard accessible", async ({ page }) => {
    const loginButton = page.getByRole("button", { name: LOGIN_BUTTON_NAME });
    await loginButton.focus();
    await expect(loginButton).toBeFocused();
  });
});

test.describe("Viewer Consent Flow", () => {
  test("should allow non-consented viewer to open viewer dashboard", async ({ page }) => {
    // Mock /api/auth/me to return a viewer without consent
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(viewerWithoutConsent),
      });
    });

    // Access viewer dashboard directly
    await page.goto("/dashboard/viewer");

    // Current behavior: viewer dashboard remains accessible
    await page.waitForURL(/\/dashboard\/viewer/, { timeout: 5000 });
    await expect(page.getByText(/歡迎回來/)).toBeVisible({ timeout: 5000 });
  });

  test("should keep core viewer actions available without consent", async ({ page }) => {
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(viewerWithoutConsent),
      });
    });

    await page.route("**/api/viewer/channels", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(noChannels),
      });
    });

    await page.goto("/dashboard/viewer");
    await expect(page.getByText(/歡迎回來/)).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole("button", { name: "實況主", exact: true })).toBeVisible();
  });

  test("should allow logout from viewer dashboard without consent", async ({ page }) => {
    let isLoggedIn = true;

    // Mock authenticated viewer without consent (changes after logout)
    await page.route("**/api/auth/me", async (route) => {
      if (isLoggedIn) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(viewerWithoutConsent),
        });
      } else {
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify(unauthorizedError),
        });
      }
    });

    // Mock logout API
    await page.route("**/api/auth/logout", async (route) => {
      isLoggedIn = false;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(loggedOutMessage),
      });
    });

    await page.route("**/api/viewer/channels", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(noChannels),
      });
    });

    await page.goto("/dashboard/viewer");
    const logoutButton = page.getByRole("button", { name: "登出" });
    await expect(logoutButton).toBeVisible({ timeout: 5000 });
    await logoutButton.click();

    // Should redirect to home page
    await page.waitForURL(HOME_URL_PATTERN, { timeout: 10000 });

    // Verify unified login button is visible
    await expect(page.getByRole("button", { name: LOGIN_BUTTON_NAME })).toBeVisible({
      timeout: 5000,
    });
  });
});

test.describe("Viewer Dashboard", () => {
  test.beforeEach(async ({ page }) => {
    // Mock authenticated viewer with consent
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(viewerWithConsent),
      });
    });

    // Mock viewer channels API
    await page.route("**/api/viewer/channels", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: "ch_1",
            channelName: "shroud",
            displayName: "Shroud",
            avatarUrl: "https://ui-avatars.com/api/?name=Shroud",
            isLive: true,
            totalWatchMinutes: 210,
            messageCount: 12,
          },
        ]),
      });
    });
  });

  test("should display viewer dashboard with welcome message", async ({ page }) => {
    await page.goto("/dashboard/viewer");

    // Wait for loading to complete and check welcome message
    await expect(page.getByText(/歡迎回來/)).toBeVisible({ timeout: 5000 });
    // Check for VIEWER DASHBOARD label in top bar
    await expect(page.getByText("VIEWER DASHBOARD")).toBeVisible();
  });

  test("should display followed channels section", async ({ page }) => {
    await page.goto("/dashboard/viewer");

    // Wait for page to load
    await expect(page.getByText("追蹤、看過或留言過的頻道")).toBeVisible({ timeout: 5000 });

    // Verify search input exists
    const searchInput = page.getByPlaceholder("搜尋頻道...");
    await expect(searchInput).toBeVisible();
  });

  test("should filter channels by search query", async ({ page }) => {
    await page.goto("/dashboard/viewer");

    // Wait for channels to load
    await expect(page.getByText("追蹤、看過或留言過的頻道")).toBeVisible({ timeout: 5000 });

    // 先正向確認頻道真的出現，否則清單壞掉
    // 時「搜尋後消失」也會假綠。用 heading exact 避免同時命中
    // 卡片上的 @shroud（getByText 子字串比對會 strict mode 錯誤）。
    const shroudHeading = page.getByRole("heading", { name: "Shroud", exact: true });
    await expect(shroudHeading).toBeVisible({ timeout: 5000 });

    const searchInput = page.getByPlaceholder("搜尋頻道...");
    await searchInput.fill("不存在的頻道名稱XYZ");

    // 過濾後頻道消失，且畫面進入搜尋無結果狀態
    await expect(shroudHeading).not.toBeVisible({ timeout: 3000 });
    await expect(page.getByText("找不到符合條件的頻道")).toBeVisible({ timeout: 3000 });

    // 清空搜尋後頻道重新出現，證明是過濾而非清單整體消失
    await searchInput.fill("");
    await expect(shroudHeading).toBeVisible({ timeout: 3000 });
  });

  test("should have logout button in header", async ({ page }) => {
    await page.goto("/dashboard/viewer");

    // Wait for page to load
    await expect(page.getByText(/歡迎回來/)).toBeVisible({ timeout: 5000 });

    // Verify logout button exists
    const logoutButton = page.getByRole("button", { name: "登出" });
    await expect(logoutButton).toBeVisible();
  });

  test("should have settings link in header", async ({ page }) => {
    await page.goto("/dashboard/viewer");

    // Wait for page to load
    await expect(page.getByText(/歡迎回來/)).toBeVisible({ timeout: 5000 });

    // Verify settings link exists
    await expect(page.getByText("帳號設定")).toBeVisible();
  });

  test("should have dashboard switch button to streamer", async ({ page }) => {
    await page.goto("/dashboard/viewer");

    // Wait for page to load
    await expect(page.getByText(/歡迎回來/)).toBeVisible({ timeout: 5000 });

    // Verify switch button exists (the "實況主" button in the switcher, use exact match)
    const switchButton = page.getByRole("button", { name: "實況主", exact: true });
    await expect(switchButton).toBeVisible();
  });
});

test.describe("Viewer Protected Routes", () => {
  test("should redirect to login when accessing viewer dashboard without auth", async ({
    page,
  }) => {
    // Mock /api/auth/me to return 401 Unauthorized
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify(unauthorizedError),
      });
    });

    // Try to access viewer dashboard directly
    await page.goto("/dashboard/viewer");

    // Should end up on home page
    await page.waitForURL(HOME_URL_PATTERN, { timeout: 10000 });

    // Verify unified login button is visible
    await expect(page.getByRole("button", { name: LOGIN_BUTTON_NAME })).toBeVisible();
  });

  test("streamer can access viewer dashboard and switch back", async ({ page }) => {
    // Mock /api/auth/me to return a streamer with viewer capabilities
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(streamerWithViewerAccess),
      });
    });

    // Mock viewer channels API
    await page.route("**/api/viewer/channels", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(noChannels),
      });
    });

    // Streamer can access viewer dashboard (unified login allows access to both)
    await page.goto("/dashboard/viewer");

    // Should be able to view the dashboard
    await expect(page.getByText(/歡迎回來/)).toBeVisible({ timeout: 5000 });

    // Switch button to go back to streamer dashboard should be visible (use exact match)
    const switchButton = page.getByRole("button", { name: "實況主", exact: true });
    await expect(switchButton).toBeVisible();
  });
});

test.describe("Dashboard Switch Feature", () => {
  test("streamer with viewer access can switch from viewer to streamer dashboard", async ({
    page,
  }) => {
    // 舊版用 viewer 身分，實況主頁 gate 判身分
    // 不符根本不抓資料，四個 streamer mock 從沒被請求、只驗到網址。
    // 改用帶 viewerId 的 streamer 身分（統一登入可進兩邊），mock
    // bootstrap 端點並斷言實況主儀表板內容真的渲染。
    await page.route("**/api/auth/me", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(streamerWithViewerAccess),
      });
    });

    await page.route("**/api/viewer/channels", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(noChannels),
      });
    });

    await page.route("**/api/streamer/dashboard", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(streamerDashboardBootstrap),
      });
    });

    await page.goto("/dashboard/viewer");
    await expect(page.getByText(/歡迎回來/)).toBeVisible({ timeout: 5000 });

    const switchButton = page.getByRole("button", { name: "實況主", exact: true });
    // dev server 首次編譯/hydration 較慢，點擊可能落在 hydration 前
    // 被吞掉；以 toPass 重試點擊直到導航發生（已導航後不再點）。
    await expect(async () => {
      if (!page.url().includes("/dashboard/streamer")) {
        await switchButton.click();
      }
      await page.waitForURL(/\/dashboard\/streamer/, { timeout: 5000 });
    }).toPass({ timeout: 30000 });
    await expect(page.getByText("STREAMER DASHBOARD")).toBeVisible({ timeout: 30000 });
  });
});
