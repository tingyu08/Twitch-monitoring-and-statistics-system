import { randomBytes } from "node:crypto";

import { defineConfig, devices } from "@playwright/test";

/**
 * 全端 E2E 設定
 *
 * 與 playwright.config.ts（page.route mock、假後端）不同：這裡起真
 * backend（production 模式、真 PostgreSQL/Redis）+ frontend 正式建置，
 * spec 完全不 mock。CI 由 ci.yml 的 e2e-fullstack job 執行；本機跑法
 * 見 e2e/README.md「Full-stack E2E」。
 *
 * 前置（CI step 或本機手動）：backend 已 build（dist/）、frontend 已
 * build（.next/）、DB 已 migrate + seed。本設定只負責起 server。
 *
 * 安全（AEB 辯論）：正式 DB 就在本機，reuseExistingServer 一律 false，
 * 且 DATABASE_URL 的資料庫名稱必須含 test，否則直接 throw——避免本機
 * 誤連正式 DB 起 production 後端（jobs/聊天監聽會跟著起來）。
 * DIRECT_DATABASE_URL 明設同值，防 prisma.config 優先讀到 .env 的正式庫。
 */
const databaseUrl = process.env.DATABASE_URL ?? "";
let databaseName = "";
try {
  databaseName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ""));
} catch {
  databaseName = "";
}
if (!/(^|_)test(_|$)/i.test(databaseName)) {
  throw new Error(
    `全端 e2e 拒絕啟動：DATABASE_URL 的資料庫名稱（${databaseName || "未設定"}）不含 test 區段。` +
      "請指向拋棄式測試庫（CI 用 e2e_test），不要連正式 DB。"
  );
}
const jwtSecret = process.env.APP_JWT_SECRET ?? "";
if (jwtSecret.length < 32) {
  throw new Error(
    "全端 e2e 需要 APP_JWT_SECRET（>=32 字元，CI 隨機產生；本機用 openssl rand -hex 32）" +
      "，spec 以同一把密鑰簽登入 cookie。"
  );
}

export default defineConfig({
  testDir: "./e2e-fullstack",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI
    ? [["list"], ["github"], ["json", { outputFile: "test-results/results.json" }]]
    : "list",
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
    actionTimeout: 30000,
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
      },
    },
  ],
  webServer: [
    {
      // 真後端：production 模式 + dummy Twitch 憑證（Twitch init/jobs
      // 背景失敗只會讓 /api/health degraded=true，不擋 API）。
      command: "node --expose-gc --max-old-space-size=460 dist/server.js",
      cwd: "../backend",
      url: "http://127.0.0.1:4000/api/health",
      reuseExistingServer: false,
      timeout: 180000,
      stdout: "pipe",
      env: {
        NODE_ENV: "production",
        PORT: "4000",
        DATABASE_URL: databaseUrl,
        DIRECT_DATABASE_URL: databaseUrl,
        // 空字串 = 記憶體模式（本機無 Redis 時可用；CI 給真 Redis）。
        REDIS_URL: process.env.REDIS_URL ?? "",
        FRONTEND_URL: "http://localhost:3000",
        TWITCH_CLIENT_ID: "e2e-dummy-client-id",
        TWITCH_CLIENT_SECRET: "e2e-dummy-client-secret",
        APP_JWT_SECRET: jwtSecret,
        // 只有後端需要，每次隨機產生，不寫死進 repo。
        VIEWER_TOKEN_ENCRYPTION_KEY:
          process.env.VIEWER_TOKEN_ENCRYPTION_KEY ?? randomBytes(32).toString("base64"),
        EVENTSUB_ENABLED: "false",
        EVENTSUB_SECRET: "",
        EVENTSUB_CALLBACK_URL: "",
        TWITCH_CHAT_BOT_STREAMER_ID: "",
        ADMIN_TWITCH_USER_IDS: "",
      },
    },
    {
      command: "npm run start",
      url: "http://localhost:3000",
      reuseExistingServer: false,
      timeout: 120000,
      stdout: "pipe",
      env: {
        NODE_ENV: "production",
        BACKEND_URL: "http://127.0.0.1:4000",
        NEXT_PUBLIC_BACKEND_URL: "http://localhost:4000",
        NEXT_PUBLIC_API_BASE_URL: "http://localhost:4000",
        // 前端 OAuth login route 需要 client id，否則導向 server_config；
        // dummy 值與後端一致，authorize URL 斷言以此為準。
        TWITCH_CLIENT_ID: "e2e-dummy-client-id",
      },
    },
  ],
});
