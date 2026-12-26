import { defineConfig, devices } from "@playwright/test";

/**
 * Playwright E2E 測試配置
 *
 * 執行測試：npx playwright test
 * 使用 Playwright 內建 page.route() 進行 API mock，不需要外部 mock server
 *
 * 第 6 輪審查 AEB（rescore-2 #47/#48）：
 * - E2E_PROD=1 時改跑正式建置（next start）；build 是 CI 的獨立 step
 *   （失敗 log 才看得到，不塞進 webServer），本機用 E2E_PROD 前先自己
 *   `npm run build`。CI 的 chromium job 與 e2e-nightly 的 firefox/webkit
 *   都設 E2E_PROD=1；本機預設仍 dev server 求迭代速度。
 * - chromium 不再帶 --disable-web-security：瀏覽器端 API 一律同源相對
 *   路徑（httpClient resolveApiBaseUrl 瀏覽器回 ""，dev 亦然），
 *   page.route fulfill 不受 CORS 限制；socket 直連
 *   NEXT_PUBLIC_BACKEND_URL 失敗會自行退避，沒有 spec 等它。
 * - CI retries 由 2 降為 1；flaky 由 json reporter +
 *   scripts/report-flaky-e2e.mjs 標記成 ::warning:: 與 step summary，
 *   不讓重試把不穩定藏起來。
 */
const isProd = process.env.E2E_PROD === "1";

export default defineConfig({
  testDir: "./e2e",
  // 第 6 輪審查 WY/ZR：CI 跑 e2e/ 下全部 spec（以前 ci.yml 逐一列檔名，
  // 新增 spec 不會跑也沒提示、改名會無聲消失）。cross-browser 曾因 mock
  // 缺 contentType 讓儀表板卡載入而被 testIgnore 排除，ZR 修好 mock 與
  // 假綠斷言後移除排除，chromium 進 CI 阻擋 job；AEB 起 firefox/webkit
  // 由 e2e-nightly.yml 每日全跑（PR 只在 e2e 相關路徑變更時跑）。
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : 2,
  reporter: process.env.CI
    ? [["list"], ["github"], ["json", { outputFile: "test-results/results.json" }]]
    : "list",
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
  webServer: {
    command: isProd ? "npm run start" : "npm run dev:next",
    url: "http://localhost:3000",
    // prod 模式不重用既有 server：本機開著 dev server 時靜默重用會
    // 把 dev 當 prod 測（假綠）。
    reuseExistingServer: !process.env.CI && !isProd,
    timeout: 120000,
    // 明設 NODE_ENV：next.config 的 isDev 決定 CSP 是否含 unsafe-eval，
    // 不能讓它跟著外層環境漂移（security-headers.spec 有哨兵斷言）。
    env: isProd ? { NODE_ENV: "production" } : {},
    stdout: isProd ? "pipe" : "ignore",
  },
});
