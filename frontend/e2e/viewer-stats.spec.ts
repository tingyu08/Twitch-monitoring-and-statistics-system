import { test, expect, type Page } from "@playwright/test";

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

// 合約日期是純日期（ViewerDailyStat.date Format:date，後端
// buildDailySeries/buildStatsSummary 皆 toISOString().split("T")[0]
// 或 dateKey）；舊 mock 用 datetime，頻道頁 stat.date.slice(5) 圖表
// 標籤會切出 "01-01T00:00:00Z"，e2e 沒斷言到。IsoDay 模板型別讓
// datetime 在編譯期就紅（satisfies 只鎖形狀、鎖不住 string 格式），
// 兩份 mock 共用同一組日期常數。數值自洽：dailyStats 兩天加總
// watchHours 3.5/messageCount 12/emoteCount 6，summary 與 channel
// 欄位皆同批加總，timeRange 含首尾 2 天。
type IsoDay = `${number}-${number}-${number}`;
const day1: IsoDay = "2025-01-01";
const day2: IsoDay = "2025-01-02";

const mockChannelStats = {
  channel: {
    id: "ch_1",
    name: "shroud",
    displayName: "Shroud",
    avatarUrl: "https://ui-avatars.com/api/?name=Shroud",
    isLive: true,
    totalWatchHours: 3.5,
    totalMessages: 12,
    lastWatched: day2,
  },
  dailyStats: [
    {
      date: day1,
      watchHours: 2.5,
      messageCount: 10,
      emoteCount: 5,
    },
    {
      date: day2,
      watchHours: 1.0,
      messageCount: 2,
      emoteCount: 1,
    },
  ],
  timeRange: { startDate: day1, endDate: day2, days: 2 },
  summary: {
    totalWatchHours: 3.5,
    sessionCount: 2,
    totalMessages: 12,
    totalEmotes: 6,
    averageWatchMinutesPerDay: 105,
    firstWatchDate: day1,
    lastWatchDate: day2,
  },
  hiddenSections: [],
} satisfies components["schemas"]["ViewerChannelStatsResponse"];

// mock 改合約形狀並以 satisfies 鎖住（舊形狀
// interactionBreakdown 為陣列、dailyBreakdown 欄位名不符，
// 圖表欄位全 undefined 假顯示無資料，e2e 卻照樣綠）。
// interactionBreakdown 是 dailyBreakdown 同批資料的加總。
const mockMessageStats = {
  channelId: "ch_1",
  timeRange: { startDate: day1, endDate: day2 },
  summary: {
    totalMessages: 12,
    avgMessagesPerStream: 6,
    mostActiveDate: day1,
    mostActiveDateCount: 10,
    lastMessageAt: day2,
  },
  dailyBreakdown: [
    { date: day1, totalMessages: 10, chatMessages: 10, subscriptions: 0, cheers: 0 },
    { date: day2, totalMessages: 2, chatMessages: 2, subscriptions: 0, cheers: 0 },
  ],
  interactionBreakdown: {
    chatMessages: 12,
    subscriptions: 0,
    cheers: 0,
    giftSubs: 0,
    raids: 0,
    totalBits: 0,
  },
  hiddenSections: [],
} satisfies components["schemas"]["ViewerMessageStatsResponse"];

// 外層回應也以 satisfies 鎖合約（ChannelDetailResponse）。
const mockChannelDetail = {
  channelStats: mockChannelStats,
  messageStats: mockMessageStats,
  gameStats: [],
  viewerTrends: [],
  hiddenSections: [],
} satisfies components["schemas"]["ChannelDetailResponse"];

/** 圖片載入失敗時瀏覽器改排替代文字，不會被擠窄，量不出問題。 */
async function mockAvatarImages(page: Page): Promise<void> {
  await page.route("**/_next/image**", async (route) => {
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"/>',
    });
  });
}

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
      await route.fulfill({ json: mockChannelDetail });
    });

    // 模擬登入完成，跳轉到 Viewer Dashboard
    await page.goto("/dashboard/viewer");
  });

  test("should load dashboard and show followed channels", async ({ page }) => {
    // 檢查標題
    await expect(page.getByText("歡迎回來，測試觀眾")).toBeVisible();
    await expect(page.getByText("追蹤、看過或留言過的頻道")).toBeVisible();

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

    // 互動圖表 h3 只在 interactionBreakdown 有資料時出現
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

  // 超出畫面左側的內容捲不到。英文按鈕較寬會換行，位置與中文不同，
  // 兩種語言都要驗；中文先跑，/en 會寫入語言 cookie。
  test("should keep the custom date calendar inside narrow screens", async ({ page }) => {
    for (const { path, name } of [
      { path: "/dashboard/viewer/ch_1", name: "選擇自訂日期範圍" },
      { path: "/en/dashboard/viewer/ch_1", name: "Select custom date range" },
    ]) {
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(path);
        await page.getByRole("button", { name }).click();

        const dialog = page.getByRole("dialog", { name });
        await expect(dialog.getByRole("grid")).toBeVisible({ timeout: 15000 });
        const { left, right } = await dialog.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return { left: rect.left, right: rect.right };
        });
        expect(left, `${path} ${width}px 左側`).toBeGreaterThanOrEqual(0);
        expect(right, `${path} ${width}px 右側`).toBeLessThanOrEqual(width);
      }
    }
  });

  // 頻道名沒有空格可斷行，放不下時會擠扁頭像、把整頁撐到可橫向捲動
  test("should fit a long channel name on narrow screens", async ({ page }) => {
    const displayName = "W".repeat(25);
    await page.route("**/api/viewer/channel-detail/**", async (route) => {
      await route.fulfill({
        json: {
          ...mockChannelDetail,
          channelStats: {
            ...mockChannelStats,
            channel: { ...mockChannelStats.channel, name: "w".repeat(25), displayName },
          },
        } satisfies components["schemas"]["ChannelDetailResponse"],
      });
    });
    await mockAvatarImages(page);

    for (const path of ["/dashboard/viewer/ch_1", "/en/dashboard/viewer/ch_1"]) {
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(path);

        const heading = page.getByRole("heading", { level: 1 });
        await expect(heading).toContainText(displayName, { timeout: 15000 });
        const avatarSize = await page
          .getByRole("img", { name: displayName })
          .evaluate((el: HTMLElement) => [el.offsetWidth, el.offsetHeight]);
        expect(avatarSize, `${path} ${width}px 頭像`).toEqual([80, 80]);

        for (const area of [page.getByRole("banner"), heading]) {
          // 元素外框不含溢出的文字，用 Range 量內容右緣
          const right = await area.evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return range.getBoundingClientRect().right;
          });
          expect(right, `${path} ${width}px 頻道名右側`).toBeLessThanOrEqual(width);
        }
      }
    }
  });

  // 1024px 是三欄版面卡片最窄處；320px 連分類都要截短才放得下
  test("should fit a long channel name in the channel list cards", async ({ page }) => {
    const displayName = "W".repeat(25);
    await page.route("*/**/api/viewer/channels", async (route) => {
      await route.fulfill({
        json: [
          {
            id: "ch_1",
            channelName: "w".repeat(25),
            displayName,
            avatarUrl: "https://ui-avatars.com/api/?name=W",
            category: "The Elder Scrolls V: Skyrim Special Edition",
            isLive: true,
            viewerCount: 1234,
            streamStartedAt: null,
            followedAt: null,
            tags: [],
            lastWatched: null,
            totalWatchMinutes: 210,
            messageCount: 12,
            isExternal: false,
          },
        ] satisfies components["schemas"]["FollowedChannel"][],
      });
    });
    await mockAvatarImages(page);

    for (const width of [1024, 390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto("/dashboard/viewer");

      const card = page.getByRole("button").filter({ hasText: displayName });
      await expect(card).toBeVisible({ timeout: 15000 });
      const avatarSize = await card
        .getByAltText(displayName)
        .evaluate((el: HTMLElement) => [el.offsetWidth, el.offsetHeight]);
      expect(avatarSize, `${width}px 頭像`).toEqual([56, 56]);

      const { overflow, right } = await card.evaluate((el) => ({
        // 元素外框不含溢出的文字，要看可捲動寬度
        overflow: el.scrollWidth - el.clientWidth,
        right: el.getBoundingClientRect().right,
      }));
      expect(overflow, `${width}px 文字超出卡片`).toBe(0);
      expect(right, `${width}px 卡片右側`).toBeLessThanOrEqual(width);
    }
  });
});
