import { createHmac } from "node:crypto";

import { test, expect } from "@playwright/test";

/**
 * 全端 E2E：真 backend（production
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
 * 觀眾案同理自簽帶 viewerId+tokenVersion=0 的 token（正式登入
 * role 仍為 streamer，viewer 權限由 middleware 放行），viewer id
 * 由 e2e-viewer-id.mjs 查 seed 觀眾 56889365 傳入 E2E_VIEWER_ID。
 * 寫入案每案先寫已知狀態、finally 還原，CI 重試不污染。
 */

// 首頁有觀眾/實況主兩顆登入按鈕，只鎖觀眾登入避免 strict mode 命中兩顆。
const LOGIN_BUTTON_NAME = /觀眾登入|Viewer sign-in/i;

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

function signViewerToken(viewerId: string, tokenVersion = 0): string {
  const secret = process.env.APP_JWT_SECRET ?? "";
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "HS256", typ: "JWT" });
  const payload = encode({
    viewerId,
    twitchUserId: "56889365",
    displayName: "E2E Viewer",
    role: "streamer",
    tokenType: "access",
    tokenVersion,
    iat: now,
    exp: now + 3600,
  });
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function requireViewerId(): string {
  const viewerId = process.env.E2E_VIEWER_ID ?? "";
  expect(
    viewerId,
    "E2E_VIEWER_ID 未設定：seed 後跑 backend/scripts/e2e-viewer-id.mjs 取得"
  ).not.toBe("");
  return viewerId;
}

const WRITE_ORIGIN = "http://localhost:3000";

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

  test("oauth login redirects to twitch authorize with matching state cookie", async ({
    request,
  }) => {
    const response = await request.get("/api/auth/login", { maxRedirects: 0 });
    expect(response.status()).toBe(307);
    const location = new URL(response.headers()["location"] ?? "");
    expect(location.origin + location.pathname).toBe("https://id.twitch.tv/oauth2/authorize");
    expect(location.searchParams.get("client_id")).toBe("e2e-dummy-client-id");
    expect(location.searchParams.get("redirect_uri")).toBe(
      "http://localhost:3000/auth/twitch/callback"
    );
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("scope")).toBe("user:read:follows");
    const state = location.searchParams.get("state") ?? "";
    expect(state).not.toBe("");
    expect(response.headers()["set-cookie"] ?? "").toContain(`twitch_auth_state=${state}`);
  });

  test("oauth callback rejects state mismatch, missing code and provider error", async ({
    request,
  }) => {
    const mismatch = await request.get("/auth/twitch/callback?code=x&state=wrong", {
      maxRedirects: 0,
      headers: { Cookie: "twitch_auth_state=right" },
    });
    expect(mismatch.status()).toBe(307);
    expect(mismatch.headers()["location"] ?? "").toContain("authError=state_mismatch");

    const noCode = await request.get("/auth/twitch/callback?state=right", {
      maxRedirects: 0,
      headers: { Cookie: "twitch_auth_state=right" },
    });
    expect(noCode.status()).toBe(307);
    expect(noCode.headers()["location"] ?? "").toContain("authError=no_code");

    const denied = await request.get("/auth/twitch/callback?error=access_denied&state=right", {
      maxRedirects: 0,
      headers: { Cookie: "twitch_auth_state=right" },
    });
    expect(denied.status()).toBe(307);
    expect(denied.headers()["location"] ?? "").toContain("authError=access_denied");
  });

  test("viewer channels returns seeded watch history from real DB", async ({ request }) => {
    const token = signViewerToken(requireViewerId());
    const response = await request.get("/api/viewer/channels", {
      headers: { Cookie: `auth_token=${token}` },
    });
    expect(response.status()).toBe(200);
    const channels = (await response.json()) as Array<{
      id: string;
      messageCount: number;
    }>;
    const ids = channels.map((channel) => channel.id);
    expect(ids).toEqual(expect.arrayContaining(["ch_1", "ch_2", "ch_3"]));
    const seeded = channels.filter((channel) => ["ch_1", "ch_2", "ch_3"].includes(channel.id));
    expect(seeded.reduce((sum, channel) => sum + channel.messageCount, 0)).toBeGreaterThan(0);
  });

  test("privacy writes persist and read back (pause + consent toggle)", async ({ request }) => {
    const token = signViewerToken(requireViewerId());
    const headers = { Cookie: `auth_token=${token}`, Origin: WRITE_ORIGIN };
    try {
      const put = await request.put("/api/viewer/privacy/settings", {
        headers,
        data: { pauseCollection: true },
      });
      expect(put.status()).toBe(200);
      const settings = await request.get("/api/viewer/privacy/settings", { headers });
      expect(((await settings.json()) as { pauseCollection: boolean }).pauseCollection).toBe(true);

      const patch = await request.patch("/api/viewer/pref/status", {
        headers,
        data: { collectChatMessages: false },
      });
      expect(patch.status()).toBe(200);
      const pref = await request.get("/api/viewer/pref/status", { headers });
      const prefBody = (await pref.json()) as {
        settings: { collectChatMessages: boolean };
      };
      expect(prefBody.settings.collectChatMessages).toBe(false);
    } finally {
      await request.put("/api/viewer/privacy/settings", {
        headers,
        data: { pauseCollection: false },
      });
      await request.patch("/api/viewer/pref/status", {
        headers,
        data: { collectChatMessages: true },
      });
    }
  });

  test("viewer endpoints reject anonymous, stale tokenVersion and cross-origin writes", async ({
    request,
  }) => {
    const viewerId = requireViewerId();
    const anonymous = await request.get("/api/viewer/privacy/settings");
    expect(anonymous.status()).toBe(401);

    const stale = await request.get("/api/viewer/privacy/settings", {
      headers: { Cookie: `auth_token=${signViewerToken(viewerId, 999)}` },
    });
    expect(stale.status()).toBe(401);
    expect(((await stale.json()) as { code?: string }).code).toBe("AUTH_TOKEN_INVALIDATED");

    const token = signViewerToken(viewerId);
    const csrf = await request.put("/api/viewer/privacy/settings", {
      headers: { Cookie: `auth_token=${token}`, Origin: "https://evil.example" },
      data: { pauseCollection: true },
    });
    expect(csrf.status()).toBe(403);
    expect(((await csrf.json()) as { code?: string }).code).toBe("CSRF_ORIGIN_REJECTED");
    const settings = await request.get("/api/viewer/privacy/settings", {
      headers: { Cookie: `auth_token=${token}` },
    });
    expect(((await settings.json()) as { pauseCollection: boolean }).pauseCollection).toBe(false);
  });

  test("viewer settings page pause toggle persists across reload", async ({ page, request }) => {
    const token = signViewerToken(requireViewerId());
    const headers = { Cookie: `auth_token=${token}`, Origin: WRITE_ORIGIN };
    await request.put("/api/viewer/privacy/settings", {
      headers,
      data: { pauseCollection: false },
    });
    try {
      await page
        .context()
        .addCookies([{ name: "auth_token", value: token, domain: "localhost", path: "/" }]);
      await page.goto("/zh-TW/dashboard/viewer/settings");
      const toggle = page.getByRole("switch", { name: "暫停資料收集" });
      await expect(toggle).toBeVisible({ timeout: 15000 });
      await expect(toggle).toHaveAttribute("aria-checked", "false");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "true", { timeout: 15000 });
      await page.reload();
      const afterReload = page.getByRole("switch", { name: "暫停資料收集" });
      await expect(afterReload).toHaveAttribute("aria-checked", "true", { timeout: 15000 });
      await afterReload.click();
      await expect(afterReload).toHaveAttribute("aria-checked", "false", { timeout: 15000 });
    } finally {
      await request.put("/api/viewer/privacy/settings", {
        headers,
        data: { pauseCollection: false },
      });
    }
  });
});
