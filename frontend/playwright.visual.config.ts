import { defineConfig, devices } from "@playwright/test";

/**
 * 視覺回歸獨立設定。
 *
 * 與 playwright.config.ts 分開：視覺回歸的建置與執行方式不同，設定互不干擾；
 * 視覺測試由 .github/workflows/quality-extras.yml 執行。用正式建置
 * （next build + next start）而非 dev server（辯論共識：dev 的字型/
 * HMR 注入會讓截圖不穩，且 Next 16 同目錄不能開第二個 dev server）。
 * CI 設 updateSnapshots: "none"，禁止 CI 自動洗基準。現行 baseline
 * 為現行首頁（觀眾/實況主兩顆登入鈕），本機 Linux 隔離副本以
 * Playwright 1.66.1（與 CI 同版）Turbopack 正式建置重產並人工
 * 看圖確認，CI 容器首次比對結果待確認；之後更新優先經
 * workflow_dispatch 產生 artifact、人工看過再提交，以 CI 容器
 * 字型環境為準（程序見 docs/guides/ci-and-deployment-notes.md）。
 * maxDiffPixelRatio 0.01 在 1280x720 約 9216 像素，較小的文字
 * 消失仍可能在門檻內；先等 CI 基準穩定再收緊，不要只靠這支 spec
 * 抓文字層級的回歸。
 */
export default defineConfig({
  testDir: "./visual",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  timeout: 60000,
  updateSnapshots: process.env.UPDATE_SNAPSHOTS === "1" ? "all" : "none",
  expect: {
    toHaveScreenshot: {
      animations: "disabled",
      caret: "hide",
      maxDiffPixelRatio: 0.01,
    },
  },
  use: {
    baseURL: "http://localhost:3100",
    locale: "zh-TW",
    timezoneId: "Asia/Taipei",
    colorScheme: "dark",
    viewport: { width: 1280, height: 720 },
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    command: "npm run build && npx next start -p 3100",
    url: "http://localhost:3100",
    reuseExistingServer: !process.env.CI,
    timeout: 300000,
    env: {
      BACKEND_URL: "https://api.ci.example.invalid",
      NEXT_PUBLIC_BACKEND_URL: "https://api.ci.example.invalid",
      NEXT_PUBLIC_API_BASE_URL: "https://api.ci.example.invalid",
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
});
