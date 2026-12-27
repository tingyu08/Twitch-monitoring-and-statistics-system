import { test, expect, type Page } from "@playwright/test";

// 首頁等 /api/auth/me 回來才顯示切換器；CI 後端是假網址，未 mock
// 會 proxy 500 卡在載入中（比照 auth.spec 先 mock 401）。
async function mockUnauthenticated(page: Page) {
  await page.route("**/api/auth/me", async (route) => {
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ error: "Unauthorized", code: "UNAUTHORIZED" }),
    });
  });
}

/**
 * 語言切換留存：next-intl middleware 只在 document 請求寫
 * NEXT_LOCALE cookie，站內軟導覽不寫，之後點無前綴連結就會被
 * Accept-Language 判定蓋回去（中文瀏覽器切 English 後跳回中文；
 * 英文瀏覽器選繁中被轉回英文）。切換器改整頁導覽到一律帶語系
 * 前綴的網址，cookie 交 middleware 寫；本檔鎖住這條契約。
 */

test("prefixed default-locale document request redirects and sets NEXT_LOCALE", async ({
  request,
}) => {
  const response = await request.get("/zh-TW/dashboard/viewer", {
    headers: { "Accept-Language": "en-US,en;q=0.9", "sec-fetch-dest": "document" },
    maxRedirects: 0,
  });

  expect(response.status()).toBe(307);
  expect(response.headers()["location"]).toContain("/dashboard/viewer");
  expect(response.headers()["set-cookie"]).toContain("NEXT_LOCALE=zh-TW");
});

test("unprefixed path follows the NEXT_LOCALE cookie over Accept-Language", async ({ request }) => {
  const english = await request.get("/dashboard/viewer", {
    headers: {
      "Accept-Language": "zh-TW,zh;q=0.9",
      Cookie: "NEXT_LOCALE=en",
      "sec-fetch-dest": "document",
    },
    maxRedirects: 0,
  });
  expect(english.status()).toBe(307);
  expect(english.headers()["location"]).toContain("/en/dashboard/viewer");

  const chinese = await request.get("/dashboard/viewer", {
    headers: {
      "Accept-Language": "en-US,en;q=0.9",
      Cookie: "NEXT_LOCALE=zh-TW",
      "sec-fetch-dest": "document",
    },
    maxRedirects: 0,
  });
  expect(chinese.status()).toBe(200);
});

test.describe("english browser", () => {
  test.use({
    locale: "en-US",
    extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" },
  });

  test("choosing Traditional Chinese stays Chinese after reload", async ({ page, context }) => {
    test.setTimeout(120000);
    test.setTimeout(120000);
    await mockUnauthenticated(page);
    await page.goto("/");
    await expect(page).toHaveURL(/\/en$/);
    await expect(
      page.getByRole("heading", { name: "Twitch Monitoring & Analytics Platform" })
    ).toBeVisible({ timeout: 30000 });

    // 登入鈕是 client 端 auth 回來後才渲染，出現即代表已 hydrate，
    // 此時操作 select 才會觸發 onChange（SSR heading 先出現不算）。
    await expect(page.getByRole("button", { name: "Viewer sign-in" })).toBeVisible({
      timeout: 30000,
    });
    await page.getByRole("combobox", { name: "Switch language" }).selectOption("zh-TW");

    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { name: "Twitch 實況監控與統計平台" })).toBeVisible({
      timeout: 30000,
    });
    const cookies = await context.cookies();
    expect(cookies.find((cookie) => cookie.name === "NEXT_LOCALE")?.value).toBe("zh-TW");

    await page.reload();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole("heading", { name: "Twitch 實況監控與統計平台" })).toBeVisible({
      timeout: 30000,
    });
  });
});

test("choosing English persists to unprefixed paths", async ({ page, context }) => {
  await mockUnauthenticated(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Twitch 實況監控與統計平台" })).toBeVisible({
    timeout: 30000,
  });

  await expect(page.getByRole("button", { name: "觀眾登入" })).toBeVisible({ timeout: 30000 });
  await page.getByRole("combobox", { name: "切換語言" }).selectOption("en");

  await expect(page).toHaveURL(/\/en$/);
  await expect(
    page.getByRole("heading", { name: "Twitch Monitoring & Analytics Platform" })
  ).toBeVisible({ timeout: 30000 });
  const cookies = await context.cookies();
  expect(cookies.find((cookie) => cookie.name === "NEXT_LOCALE")?.value).toBe("en");

  // 站內多數連結是無前綴路徑；cookie 已寫入時 middleware 應判 en，
  // 不再被中文 Accept-Language 蓋回中文。
  await page.goto("/privacy-policy");
  await expect(page).toHaveURL(/\/en\/privacy-policy$/);
});
