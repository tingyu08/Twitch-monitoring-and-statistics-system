import { defineConfig, devices } from "@playwright/test";

/**
 * Playwright E2E 測試配置
 *
 * 執行測試：npx playwright test
 * 使用 Playwright 內建 page.route() 進行 API mock，不需要外部 mock server
 */
export default defineConfig({
  testDir: "./e2e",
  // 第 6 輪審查 WY：CI 跑 e2e/ 下全部 spec，唯獨 cross-browser 暫不納入
  // （ZJ 已移除其 networkidle 與恆真斷言，但本機 chromium 實跑 14/15，
  // Grid 佈局一支因現行 mock 下儀表板呈空白頁而失敗，mock 修好前不進 CI）。
  // 以前 ci.yml 逐一列 9 支檔名，新增 spec 不會跑
  // 也沒提示、改名會無聲消失；改在這裡排除，ci.yml 不再列檔名。
  // 注意：本機設 CI=true 時 test:e2e:cross-browser 也會找不到測試。
  testIgnore: process.env.CI ? /cross-browser\.spec\.ts$/ : undefined,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : 2,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  // 增加全域 timeout
  timeout: 60000,
  use: {
    baseURL: "http://localhost:3000",
    locale: "zh-TW",
    extraHTTPHeaders: {
      "Accept-Language": "zh-TW,zh;q=0.9",
    },
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
    viewport: { width: 1280, height: 720 },
    // 更長的 action timeout
    actionTimeout: 30000,
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          args: ["--disable-web-security"],
        },
      },
    },
    {
      name: "firefox",
      use: {
        ...devices["Desktop Firefox"],
      },
    },
    {
      name: "webkit",
      use: {
        ...devices["Desktop Safari"],
      },
    },
  ],
  // 自動啟動 Next.js dev server
  webServer: {
    command: "npm run dev:next",
    url: "http://localhost:3000",
    reuseExistingServer: !process.env.CI,
    timeout: 120000,
  },
});
