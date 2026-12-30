/**
 * 安全標頭、CORS 與 RBAC 整合測試。
 *
 * 舊版在測試內自組 express app、自己掛 helmet/cors，測的是測試的設定
 * 而非正式 app.ts：正式 app 的 CSP/CORS 改壞（或拿掉）測試仍綠。
 * 本版直接載入正式 app（default export），所有斷言打真路由：
 * - 標頭/CORS 打公開根路由 GET /；
 * - auth/RBAC 逐條打 ADMIN_ROUTES 列出的管理路由（requireAuth(["streamer"])
 *   + requireAdmin 兩層），以白名單 env 區分兩層各自的拒絕。
 * Redis 三變數清空避免本機 .env 建 BullMQ 連線（同 openapi 真 app 測試）。
 */
import request from "supertest";

// FRONTEND_URL 設獨特值，否則預設值與 app.ts 寫死的
// localhost 相同，把 frontendOrigin 從 CORS 拿掉測試仍綠。env 模組在
// import 時讀值，jwt.utils 與 app 都須在設好 env 後才 require。
process.env.FRONTEND_URL = "https://app.example.test/";
process.env.REDIS_URL = "";
process.env.REDIS_URI = "";
process.env.REDIS_CONNECTION_STRING = "";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const app = (require("../../app") as typeof import("../../app")).default;
const { signAccessToken } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../utils/jwt.utils") as typeof import("../../utils/jwt.utils");

const ADMIN_ID = "admin-streamer-1";
// 兩組路由在 app.ts 各自掛守衛，漏掛只影響該組，必須逐組驗。各挑一條
// 不碰 DB 的 GET：守衛放行就回 200，拿掉守衛時 403 案例才會紅。
const ADMIN_ROUTES = ["/api/admin/performance/slow", "/api/admin/tokens/last-validation"];

function cookieFor(role: "streamer" | "viewer", twitchUserId: string): string {
  return `auth_token=${signAccessToken({
    twitchUserId,
    displayName: "TestUser",
    role,
    ...(role === "streamer" ? { streamerId: "1" } : { viewerId: "2" }),
  })}`;
}

describe("正式 app 安全標頭（Helmet）", () => {
  it("回 X-Content-Type-Options: nosniff", async () => {
    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("回 X-Frame-Options: SAMEORIGIN", async () => {
    const res = await request(app).get("/");
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
  });

  // 指令順序照 helmet 預設清單，覆寫只換值、不移位。順序本身不影響瀏覽器
  // 判讀（每個指令只出現一次）；升級後若只有順序變，先核對指令與值無增減
  // 再更新這串。
  it("CSP 整串鎖定（含 helmet 預設併入的指令，漂移即紅）", async () => {
    const res = await request(app).get("/");
    expect(res.headers["content-security-policy"]).toBe(
      "default-src 'none';base-uri 'self';font-src 'self' https: data:;" +
        "form-action 'self';frame-ancestors 'none';img-src 'self' data:;" +
        "object-src 'none';script-src 'self';script-src-attr 'none';" +
        "style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests"
    );
  });

  it("Cross-Origin-Resource-Policy 為 cross-origin（正式設定）", async () => {
    const res = await request(app).get("/");
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
  });

  it("未知路徑的 JSON 404 也帶安全標頭", async () => {
    const res = await request(app).get("/definitely-not-a-route");
    expect(res.status).toBe(404);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
  });
});

describe("正式 app CORS", () => {
  it("允許 FRONTEND_URL 設定來源（正規化去尾斜線）並帶 credentials", async () => {
    const res = await request(app).get("/").set("Origin", "https://app.example.test");
    expect(res.headers["access-control-allow-origin"]).toBe("https://app.example.test");
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("非 production 另允許 localhost:3000", async () => {
    const res = await request(app).get("/").set("Origin", "http://localhost:3000");
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
  });

  it("不允許未設定來源：不回 ACAO 標頭", async () => {
    const res = await request(app).get("/").set("Origin", "https://evil.example.com");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("預檢請求回允許的方法與標頭", async () => {
    const res = await request(app)
      .options("/api/health")
      .set("Origin", "https://app.example.test")
      .set("Access-Control-Request-Method", "GET");
    expect(res.headers["access-control-allow-origin"]).toBe("https://app.example.test");
    expect(res.headers["access-control-allow-methods"]).toContain("GET");
  });
});

describe.each(ADMIN_ROUTES)("正式 app JWT 驗證與 RBAC（%s）", (adminRoute) => {
  const originalAdminIds = process.env.ADMIN_TWITCH_USER_IDS;

  beforeAll(() => {
    process.env.ADMIN_TWITCH_USER_IDS = ADMIN_ID;
  });

  afterAll(() => {
    if (originalAdminIds === undefined) {
      delete process.env.ADMIN_TWITCH_USER_IDS;
    } else {
      process.env.ADMIN_TWITCH_USER_IDS = originalAdminIds;
    }
  });

  it("無 token 回 401 UNAUTHORIZED", async () => {
    const res = await request(app).get(adminRoute);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("UNAUTHORIZED");
    expect(res.body.error).toBe("Unauthorized");
  });

  it("無效 token 回 401 AUTH_TOKEN_INVALID", async () => {
    const res = await request(app).get(adminRoute).set("Cookie", "auth_token=invalid-token");
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("AUTH_TOKEN_INVALID");
  });

  it("viewer token 即使 ID 在 admin 白名單也回 403（RBAC 層先擋）", async () => {
    const res = await request(app).get(adminRoute).set("Cookie", cookieFor("viewer", ADMIN_ID));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("FORBIDDEN");
  });

  it("streamer 非 admin 白名單回 403（requireAdmin 層擋）", async () => {
    const res = await request(app)
      .get(adminRoute)
      .set("Cookie", cookieFor("streamer", "streamer-not-admin"));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("FORBIDDEN");
  });

  it("streamer 且在 admin 白名單回 200（兩層皆放行）", async () => {
    const res = await request(app).get(adminRoute).set("Cookie", cookieFor("streamer", ADMIN_ID));
    expect(res.status).toBe(200);
  });
});

describe("正式 app viewer 路由 RBAC", () => {
  it("streamer 打 viewer 路由不被 RBAC 擋（super role，驗證層回 400）", async () => {
    // PATCH /api/viewer/pref/status 帶未知欄位在 validateRequest 被擋，
    // 不碰 DB；回 400 而非 403 證明 streamer 通過 viewer RBAC。
    const res = await request(app)
      .patch("/api/viewer/pref/status")
      .set("Cookie", cookieFor("streamer", "streamer-super"))
      .send({ unknownField: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
  });
});
