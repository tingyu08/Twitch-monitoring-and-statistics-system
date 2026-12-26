import { defineConfig, devices } from "@playwright/test";

/**
 * 視覺回歸獨立設定（第 6 輪審查 AEN，rescore-2 #43）。
 *
 * 與 playwright.config.ts 分開：AEB 正在改 e2e/CI 設定，本批不碰它；
 * 視覺測試由 .github/workflows/quality-extras.yml 執行。用正式建置
 * （next build + next start）而非 dev server（辯論共識：dev 的字型/
 * HMR 注入會讓截圖不穩，且 Next 16 同目錄不能開第二個 dev server）。
 * CI 設 updateSnapshots: "none"，baseline 只能經 workflow_dispatch
 * 帶 update 參數產生 artifact、人工看過再提交，禁止 CI 自動洗基準。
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
