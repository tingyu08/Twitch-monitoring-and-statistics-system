import { createHmac } from "node:crypto";

import { test, expect } from "@playwright/test";

/**
 * 全端 E2E（第 6 輪審查 AEB，rescore-2 #41）：真 backend（production
 * 模式 + 真 PostgreSQL/Redis + seed 資料）+ frontend 正式建置，
 * 完全不 mock。設定見 playwright.fullstack.config.ts，本機跑法見
 * e2e/README.md「Full-stack E2E」。
 *
 * seed 固定資料（backend/prisma/seed.ts）：mock 頻道 ch_1..ch_5，
 * ch_1 的實況主 twitchUserId=mock_streamer_ch_1，每週 3-5 場、共
 * 13 週場次。登入 cookie 用 APP_JWT_SECRET 自簽（與後端
 * signAccessToken 同形狀：HS256、tokenType=access、role=streamer、
 * 不帶 viewerId 故不查 tokenVersion），streamer id 由 CI 在 seed 後
 * 以 backend/scripts/e2e-streamer-id.mjs 查出傳入 E2E_STREAMER_ID。
 */

const LOGIN_BUTTON_NAME = /前往登入|登入|log\s?in|sign\s?in|twitch/i;

function signAccessToken(streamerId: string): string {
  const secret = process.env.APP_JWT_SECRET ?? "";
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({
    streamerId,
    twitchUserId: "mock_streamer_ch_1",
    displayName: "E2E Streamer",
    role: "streamer",
    tokenType: "access",
    iat: now,
    exp: now + 3600,
  });
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

test.describe("Full-stack (real backend + seed data)", () => {
  test("health check through frontend origin reaches real backend and DB", async ({ request }) => {
    // 經 Next rewrites 打真後端：DB 不通時後端回 503，這裡 200+healthy
    // 同時證明 rewrite、後端程序與 PostgreSQL 連線都活著。
    // degraded 不斷言：dummy Twitch 憑證下聊天監聽不可用，production
    // 會 degraded=true，但 status 仍 healthy（health.routes 設計）。
    const response = await request.get("/api/health");
    expect(response.status()).toBe(200);
    const body = (await response.json()) as { status?: string };
    expect(body.status).toBe("healthy");

    const ping = await request.get("http://127.0.0.1:4000/api/health/ping");
    expect(ping.status()).toBe(200);
  });

  test("unauthenticated home shows login with real 401 from backend", async ({ page }) => {
    const authMe = page.waitForResponse(
      (response) => response.url().includes("/api/auth/me") && response.status() === 401
    );
    await page.goto("/");
    const response = await authMe;
    // code 來自真後端 requireAuth（mock 版只有 error 字串），
    // 證明這 401 不是任何攔截產生的。
    const body = (await response.json()) as { code?: string };
    expect(body.code).toBe("UNAUTHORIZED");
    await expect(page.getByRole("button", { name: LOGIN_BUTTON_NAME })).toBeVisible();
  });

  test("public game-stats returns seeded sessions from real DB", async ({ request }) => {
    const response = await request.get("/api/streamer/ch_1/game-stats?range=90d");
    expect(response.status()).toBe(200);
    const stats = (await response.json()) as Array<{
      gameName: string;
      totalHours: number;
      streamCount: number;
    }>;
    expect(Array.isArray(stats)).toBe(true);
    expect(stats.length).toBeGreaterThan(0);
    for (const row of stats) {
      expect(row.totalHours).toBeGreaterThan(0);
    }
    // seed：13 週 × 每週至少 3 場，90 天窗內場次加總遠大於 9；
    // 用寬鬆下限防隨機分布與窗界抖動。
    const totalStreams = stats.reduce((sum, row) => sum + row.streamCount, 0);
    expect(totalStreams).toBeGreaterThanOrEqual(9);
  });

  test("logged-in streamer dashboard shows real summary data", async ({ page, request }) => {
    const streamerId = process.env.E2E_STREAMER_ID ?? "";
    expect(
      streamerId,
      "E2E_STREAMER_ID 未設定：seed 後跑 backend/scripts/e2e-streamer-id.mjs 取得"
    ).not.toBe("");
    const token = signAccessToken(streamerId);

    // 先以 API 確認真後端 summary 有 seed 資料，再驗瀏覽器畫面顯示同值，
    // 證明 瀏覽器 → Next → 後端 → DB 整條鏈。
    const summaryResponse = await request.get("/api/streamer/me/summary?range=30d", {
      headers: { Cookie: `auth_token=${token}` },
    });
    expect(summaryResponse.status()).toBe(200);
    const summary = (await summaryResponse.json()) as {
      totalStreamHours: number;
      totalStreamSessions: number;
    };
    expect(summary.totalStreamHours).toBeGreaterThan(0);
    expect(summary.totalStreamSessions).toBeGreaterThan(0);

    await page
      .context()
      .addCookies([{ name: "auth_token", value: token, domain: "localhost", path: "/" }]);
    await page.goto("/dashboard/streamer");
    await expect(page.getByTestId("dashboard-container")).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId("summary-section")).toContainText(
      String(summary.totalStreamHours),
      { timeout: 15000 }
    );
  });
});
