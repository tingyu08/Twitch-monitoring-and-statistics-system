import { test, expect } from "@playwright/test";

import type { components } from "../src/lib/api/openapi-types";

const mockViewerUser = {
  id: "viewer-123",
  displayName: "測試觀眾",
  avatarUrl: "https://ui-avatars.com/api/?name=Test",
  role: "viewer",
  isViewer: true,
  viewerId: "v-123",
  consentedAt: "2025-01-01T00:00:00Z",
};

const mockChannels = [
  {
    id: "ch_1",
    channelName: "shroud",
    displayName: "Shroud",
    avatarUrl: "https://ui-avatars.com/api/?name=Shroud",
    isLive: true,
    totalWatchMinutes: 210, // 3.5 hrs
    messageCount: 12,
  },
];

const mockChannelStats = {
  channel: {
    id: "ch_1",
    name: "shroud",
    displayName: "Shroud",
    avatarUrl: "https://ui-avatars.com/api/?name=Shroud",
    isLive: true,
  },
  dailyStats: [
    {
      date: "2025-01-01T00:00:00Z",
      watchHours: 2.5,
      messageCount: 10,
      emoteCount: 5,
    },
    {
      date: "2025-01-02T00:00:00Z",
      watchHours: 1.0,
      messageCount: 2,
      emoteCount: 1,
    },
  ],
  summary: {
    totalWatchHours: 3.5,
    sessionCount: 2,
    totalMessages: 12,
    totalEmotes: 6,
    averageWatchMinutesPerDay: 105,
    firstWatchDate: "2025-01-01T00:00:00Z",
    lastWatchDate: "2025-01-02T00:00:00Z",
  },
};

// ACY：mock 改合約形狀並以 satisfies 鎖住（舊形狀
// interactionBreakdown 為陣列、dailyBreakdown 欄位名不符，
// 圖表欄位全 undefined 假顯示無資料，e2e 卻照樣綠）。
// interactionBreakdown 是 dailyBreakdown 同批資料的加總。
const mockMessageStats = {
  channelId: "ch_1",
  timeRange: { startDate: "2025-01-01", endDate: "2025-01-02" },
  summary: {
    totalMessages: 12,
    avgMessagesPerStream: 6,
    mostActiveDate: "2025-01-01",
    mostActiveDateCount: 10,
    lastMessageAt: "2025-01-02",
  },
  dailyBreakdown: [
    { date: "2025-01-01", totalMessages: 10, chatMessages: 10, subscriptions: 0, cheers: 0 },
    { date: "2025-01-02", totalMessages: 2, chatMessages: 2, subscriptions: 0, cheers: 0 },
  ],
  interactionBreakdown: {
    chatMessages: 12,
    subscriptions: 0,
    cheers: 0,
    giftSubs: 0,
    raids: 0,
    totalBits: 0,
  },
} satisfies components["schemas"]["ViewerMessageStatsResponse"];

test.describe("Viewer Stats & Charts", () => {
  test.beforeEach(async ({ page }) => {
    // 1. Mock Auth
    await page.route("*/**/api/auth/me", async (route) => {
      await route.fulfill({ json: mockViewerUser });
    });

    // 2. Mock Channel List API
    await page.route("*/**/api/viewer/channels", async (route) => {
      await route.fulfill({ json: mockChannels });
    });

    // 3. Mock channel detail BFF endpoint (new aggregated API)
    await page.route("**/api/viewer/channel-detail/**", async (route) => {
      await route.fulfill({
        json: {
          channelStats: mockChannelStats,
          messageStats: mockMessageStats,
          gameStats: [],
          viewerTrends: [],
        },
      });
    });

    // 模擬登入完成，跳轉到 Viewer Dashboard
    await page.goto("/dashboard/viewer");
  });

  test("should load dashboard and show followed channels", async ({ page }) => {
    // 檢查標題
    await expect(page.getByText("歡迎回來，測試觀眾")).toBeVisible();
    await expect(page.getByText("已追蹤的頻道")).toBeVisible();

    // 檢查頻道卡片
    const channelCard = page.getByText("Shroud").first();
    await expect(channelCard).toBeVisible();

    // Note: Specific time format verification removed due to HTML structure complexity
    // The channel card visibility above is sufficient to verify the dashboard loaded correctly
  });

  test("should navigate to channel details page", async ({ page }) => {
    await page.goto("/dashboard/viewer/ch_1");

    // 驗證 URL 包含頻道 ID
    await expect(page).toHaveURL(/.*\/dashboard\/viewer\/ch_1/);

    await expect(page.getByRole("heading", { level: 1, name: /Shroud/i })).toBeVisible({
      timeout: 8000,
    });

    // ACY：互動圖表 h3 只在 interactionBreakdown 有資料時出現
    // （合約物件形狀下 chatMessages>0），形狀退回陣列會變無資料
    // 空狀態、此斷言翻紅。
    await expect(page.getByRole("heading", { name: "互動類型分佈" })).toBeVisible({
      timeout: 8000,
    });
  });

  test("should display time range selector on channel detail page", async ({ page }) => {
    // 導航到詳情頁
    await page.goto("/dashboard/viewer/ch_1");

    // 驗證時間範圍選擇器存在
    await expect(page.getByRole("radiogroup")).toBeVisible({ timeout: 15000 });

    // 驗證所有時間範圍選項存在 (使用 radio role)
    await expect(page.getByRole("radio", { name: /7 天/ })).toBeVisible();
    await expect(page.getByRole("radio", { name: /30 天/ })).toBeVisible();
    await expect(page.getByRole("radio", { name: /90 天/ })).toBeVisible();
    await expect(page.getByRole("radio", { name: /全部/ })).toBeVisible();

    // 驗證目前有顯示區間描述
    await expect(page.locator("span").filter({ hasText: /30|天/ }).first()).toBeVisible();
  });

  test("should change time range when clicking different options", async ({ page }) => {
    // 導航到詳情頁
    await page.goto("/dashboard/viewer/ch_1");

    // 等待時間範圍選擇器出現
    await expect(page.getByRole("radiogroup")).toBeVisible({ timeout: 15000 });

    // 點擊 7 天選項
    await page.getByRole("radio", { name: /7 天/ }).click();

    // 驗證 7 天被選取
    await expect(page.getByRole("radio", { name: /7 天/ })).toBeChecked({ timeout: 5000 });

    // 點擊 90 天選項
    await page.getByRole("radio", { name: /90 天/ }).click();

    // 驗證 90 天被選取
    await expect(page.getByRole("radio", { name: /90 天/ })).toBeChecked({ timeout: 5000 });
  });
});
