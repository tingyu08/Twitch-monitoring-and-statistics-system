import { test, expect, type Locator, type Request } from "@playwright/test";

import type { components } from "../src/lib/api/openapi-types";

// API mock 綁 OpenAPI 合約型別（比照 viewer-auth），後端改合約
// 重新產生 openapi-types 後編譯期就爆，不靠 e2e 假綠。
type Schemas = components["schemas"];

// Mock data for viewer footprint tests
const mockViewerUser = {
  displayName: "測試觀眾",
  avatarUrl: "https://ui-avatars.com/api/?name=Test",
  role: "viewer",
  viewerId: "v-123",
  twitchUserId: "t-123",
  consentedAt: "2025-01-01T00:00:00Z",
  consentVersion: 2,
  grantedScopes: null,
} satisfies Schemas["AuthMeResponse"];

const mockLifetimeStats = {
  channelId: "ch_1",
  channelName: "shroud",
  channelDisplayName: "Shroud",
  lifetimeStats: {
    watchTime: {
      totalMinutes: 15600,
      totalHours: 260,
      avgSessionMinutes: 45,
      firstWatchedAt: "2024-01-15T10:00:00Z",
      lastWatchedAt: "2025-12-11T20:30:00Z",
    },
    messages: {
      totalMessages: 3420,
      chatMessages: 3100,
      subscriptions: 12,
      cheers: 150,
      totalBits: 15000,
    },
    loyalty: {
      trackingDays: 331,
      longestStreakDays: 45,
      currentStreakDays: 7,
    },
    activity: {
      activeDaysLast30: 18,
      activeDaysLast90: 52,
      mostActiveMonth: "2025-11",
      mostActiveMonthCount: 22,
    },
    rankings: {
      watchTimePercentile: 92.5,
      messagePercentile: 87.3,
    },
  },
  badges: [
    {
      id: "iron-fan",
      name: "鐵粉",
      category: "watch-time",
      unlockedAt: "2025-06-01T00:00:00Z",
      progress: 100,
    },
    {
      id: "chatterbox",
      name: "話痨",
      category: "interaction",
      unlockedAt: "2025-03-15T00:00:00Z",
      progress: 100,
    },
  ],
  radarScores: {
    watchTime: 85,
    interaction: 78,
    loyalty: 90,
    activity: 60,
    contribution: 45,
    community: 67,
  },
  hiddenSections: [],
} satisfies Schemas["LifetimeStatsResponse"];

// 後端固定回傳全部徽章；預設資料只有兩枚，量不到最後一排的位置
const allBadgeIds = [
  "newcomer",
  "loyal-viewer",
  "veteran-fan",
  "iron-fan",
  "legendary",
  "first-words",
  "chatty",
  "influencer",
  "super-chatty",
  "new-follower",
  "long-term",
  "og-fan",
  "die-hard",
  "streak-7",
  "streak-30",
  "streak-90",
];

// 各卡片文字最長的情況：聊天占比 100%、最長連續三位數天數、全部徽章
const mockFullestStats = {
  ...mockLifetimeStats,
  lifetimeStats: {
    ...mockLifetimeStats.lifetimeStats,
    messages: { ...mockLifetimeStats.lifetimeStats.messages, chatMessages: 3420 },
    loyalty: { ...mockLifetimeStats.lifetimeStats.loyalty, longestStreakDays: 365 },
  },
  badges: allBadgeIds.map((id) => ({ id, name: id, category: "loyalty" as const, progress: 0 })),
} satisfies Schemas["LifetimeStatsResponse"];

// 預設版面只有一列高的卡片
const oneRowCardIds = [
  "total-watch-time",
  "total-messages",
  "tracking-days",
  "streak",
  "most-active-month",
  "ranking",
  "avg-session",
];

/** 卡片底邊與文字底邊的距離；負值表示文字掉出卡片。 */
function roomBelow(label: Locator): Promise<number> {
  return label.evaluate(async (el) => {
    const card = el.closest("[data-card-id]");
    if (!card) throw new Error("label is outside the card grid");
    // 格線用 CSS transition 調整卡片寬高，變到一半時文字還沒折行，會誤判通過
    await Promise.allSettled(card.getAnimations().map((animation) => animation.finished));
    return card.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom;
  });
}

function isLayoutSave(request: Request): boolean {
  return request.method() === "POST" && request.url().endsWith("/api/viewer/dashboard-layout");
}

function savedLayout(request: Request) {
  return (request.postDataJSON() as { layout: Schemas["DashboardLayoutItem"][] }).layout;
}

test.describe("Viewer Footprint Dashboard", () => {
  test.beforeEach(async ({ page }) => {
    // Mock Auth API
    await page.route("*/**/api/auth/me", async (route) => {
      await route.fulfill({ json: mockViewerUser });
    });

    // Mock Lifetime Stats API
    await page.route("*/**/api/viewer/**/channels/**/lifetime-stats", async (route) => {
      await route.fulfill({ json: mockLifetimeStats });
    });

    // Mock Dashboard Layout API (GET)
    await page.route("*/**/api/viewer/dashboard-layout/**", async (route) => {
      if (route.request().method() === "GET") {
        await route.fulfill({
          json: { layout: null } satisfies Schemas["DashboardLayoutResponse"],
        });
      } else if (route.request().method() === "DELETE") {
        await route.fulfill({ json: { success: true } satisfies Schemas["SuccessResponse"] });
      } else {
        await route.fulfill({ json: { success: true } satisfies Schemas["SuccessResponse"] });
      }
    });

    // Mock Dashboard Layout API (POST)
    await page.route("*/**/api/viewer/dashboard-layout", async (route) => {
      if (route.request().method() === "POST") {
        await route.fulfill({ json: { success: true } satisfies Schemas["SuccessResponse"] });
      }
    });
  });

  test("should load dashboard successfully", async ({ page }) => {
    await page.goto("/dashboard/viewer/footprint/ch_1");

    // Wait for page title
    await expect(page.getByRole("heading", { level: 1 })).toContainText("觀眾足跡總覽", {
      timeout: 30000,
    });

    // Check for channel name displayed (use exact match to avoid multiple elements)
    await expect(page.getByText("Shroud", { exact: true }).first()).toBeVisible();

    // 唯一 main 含 h1、唯一 banner（麵包屑 header 在 main 外）
    await expect(page.getByRole("main")).toHaveCount(1);
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toContainText(
      "觀眾足跡總覽"
    );
    await expect(page.getByRole("banner")).toHaveCount(1);
  });

  test("should show reset button", async ({ page }) => {
    await page.goto("/dashboard/viewer/footprint/ch_1");

    // Wait for grid to load by waiting for the reset button
    await expect(page.getByRole("button", { name: "重置佈局" })).toBeVisible({
      timeout: 30000,
    });
  });

  test("should display stat cards", async ({ page }) => {
    await page.goto("/dashboard/viewer/footprint/ch_1");

    // Wait for page to load
    await expect(page.getByRole("heading", { level: 1 })).toContainText("觀眾足跡總覽", {
      timeout: 30000,
    });

    // Verify stat cards are visible
    await expect(page.getByText("總觀看時數")).toBeVisible();
    await expect(page.getByText("總留言數")).toBeVisible();
  });

  test("should display radar chart", async ({ page }) => {
    await page.goto("/dashboard/viewer/footprint/ch_1");

    // Wait for page to load
    await expect(page.getByRole("heading", { level: 1 })).toContainText("觀眾足跡總覽", {
      timeout: 30000,
    });

    // Verify radar chart card is visible
    await expect(page.getByText("投入分析")).toBeVisible();
  });

  test("should display badges", async ({ page }) => {
    await page.goto("/dashboard/viewer/footprint/ch_1");

    // Wait for page to load
    await expect(page.getByRole("heading", { level: 1 })).toContainText("觀眾足跡總覽", {
      timeout: 30000,
    });

    // Verify badges card is visible
    await expect(page.getByText("成就徽章")).toBeVisible();
  });

  // 卡片不透明且固定列高，內容超出就被下一列蓋住；DOM 可見性斷言
  // 抓不到遮擋，須查該座標最上層的元素。768px 是桌機版面最窄處。
  test("should not cover the longest streak in the default layout", async ({ page }) => {
    for (const width of [1280, 768, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/dashboard/viewer/footprint/ch_1");

      const longest = page.locator('[data-card-id="streak"]').getByText("45", { exact: true });
      await expect(longest).toBeVisible({ timeout: 30000 });
      await expect
        .poll(
          () =>
            longest.evaluate((el) => {
              el.scrollIntoView({ block: "center" });
              const rect = el.getBoundingClientRect();
              return document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 1) === el;
            }),
          { message: `最長連續天數在 ${width}px 寬被蓋住` }
        )
        .toBe(true);
    }
  });

  // 英文較長，折行位置與中文不同，兩種語言都要量。1024px 起字級與間距
  // 放大，768px 是桌機版面最窄處，320px 是手機最窄處。
  for (const { locale, path, note, lastBadge } of [
    {
      locale: "zh-TW",
      path: "/dashboard/viewer/footprint/ch_1",
      note: "可能含依聊天訊息推估的時數",
      lastBadge: "連續 90 天",
    },
    {
      locale: "en",
      path: "/en/dashboard/viewer/footprint/ch_1",
      note: "May include chat estimates",
      lastBadge: "90 Days Streak",
    },
  ]) {
    test(`should keep the last line inside the cards (${locale})`, async ({ page }) => {
      await page.route("*/**/api/viewer/**/channels/**/lifetime-stats", async (route) => {
        await route.fulfill({ json: mockFullestStats });
      });

      for (const width of [1280, 1024, 768, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await page.goto(path);

        for (const [cardId, text] of [
          ["total-watch-time", note],
          ["badges", lastBadge],
        ] as const) {
          const card = page.locator(`[data-card-id="${cardId}"]`);
          const label = card.getByText(text, { exact: true });
          await expect(label).toBeVisible({ timeout: 30000 });
          await expect
            .poll(() => roomBelow(label), { message: `${cardId} 在 ${width}px 寬掉出卡片` })
            .toBeGreaterThanOrEqual(0);
        }

        for (const cardId of oneRowCardIds) {
          const lastLine = page.locator(`[data-card-id="${cardId}"] h3 + div *`).last();
          await expect
            .poll(() => roomBelow(lastLine), { message: `${cardId} 在 ${width}px 寬掉出卡片` })
            .toBeGreaterThanOrEqual(0);
        }

        // 內容比卡片高時，flex 會先壓縮把手，壓到只剩幾 px 就按不到
        const handleHeights = await page
          .locator(".drag-handle")
          .evaluateAll((els: HTMLElement[]) => els.map((el) => el.offsetHeight));
        expect(handleHeights, `${width}px 寬的把手高度`).toEqual(Array(9).fill(24));
      }
    });
  }

  // 頻道名沒有空格可斷行，放不下時會把整頁撐到可橫向捲動
  test("should fit a long channel name on narrow screens", async ({ page }) => {
    const channelDisplayName = "W".repeat(25);
    await page.route("*/**/api/viewer/**/channels/**/lifetime-stats", async (route) => {
      await route.fulfill({
        json: {
          ...mockLifetimeStats,
          channelName: "w".repeat(25),
          channelDisplayName,
        } satisfies Schemas["LifetimeStatsResponse"],
      });
    });

    for (const path of [
      "/dashboard/viewer/footprint/ch_1",
      "/en/dashboard/viewer/footprint/ch_1",
    ]) {
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(path);

        const breadcrumb = page.getByRole("banner");
        const pageHeader = page.getByRole("main").locator("section");
        const gridTitle = page.getByRole("heading", { level: 2 });
        for (const area of [breadcrumb, pageHeader, gridTitle]) {
          await expect(area).toContainText(channelDisplayName, { timeout: 30000 });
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

  test("should move and resize a card with the keyboard", async ({ page }) => {
    await page.goto("/dashboard/viewer/footprint/ch_1");
    const handle = page.getByRole("button", { name: "移動或縮放「連續活躍」卡片" });
    await expect(handle).toBeVisible({ timeout: 30000 });

    const saved = page.waitForRequest(isLayoutSave);
    await handle.focus();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Shift+ArrowDown");
    await expect(page.getByText("第 1 列、第 9 欄，寬 3 格、高 2 格")).toBeAttached();
    await expect(handle).toBeFocused();

    // 存檔內容經過真格線，格線若另外搬動卡片，這裡的座標會不同
    const layout = savedLayout(await saved);
    expect(layout.find(({ i }) => i === "streak")).toMatchObject({ x: 8, y: 0, w: 3, h: 2 });
    expect(layout.find(({ i }) => i === "tracking-days")).toMatchObject({ x: 6, y: 2 });
    expect(layout.find(({ i }) => i === "badges")).toMatchObject({ x: 6, y: 3 });
  });

  // 把手為了鍵盤改成 button，滑鼠拖曳須照常、且不留下焦點
  test("should still drag a card by its handle with the mouse", async ({ page }) => {
    await page.goto("/dashboard/viewer/footprint/ch_1");
    const handle = page.getByRole("button", { name: "移動或縮放「連續活躍」卡片" });
    await handle.hover();
    const box = await handle.boundingBox();
    if (!box) throw new Error("card handle has no box");

    const saved = page.waitForRequest(isLayoutSave);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - box.width, y, { steps: 10 });
    await page.mouse.up();

    const streak = savedLayout(await saved).find(({ i }) => i === "streak");
    expect(streak?.x).toBeLessThan(9);
    await expect(handle).not.toBeFocused();
  });
});
