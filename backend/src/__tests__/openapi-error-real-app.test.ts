/**
 * 第 6 輪審查 YJ：非 401 無 body schema 錯誤回應的真回應驗證
 * （與 401 全掃分檔，限流額度分開）。涵蓋 callback 400/403、
 * client-error 400/413/415/429（413 由全域 error handler 產生，
 * 必須真 app）、stream-hourly 400、pref/opt-all 400、revenue
 * export 400 三分支（PDF 超限帶 suggestion，RevenueExportErrorResponse）。
 * YV 再加 settings/templates/games、revenue 五 GET、admin tokens
 * 新文件化 26 筆的真回應（403 用不帶 streamerId 的合法 token、
 * 404/502/504 在 service 邊界 spy，其餘 handler 真跑）。
 * token 不帶 viewerId 時 requireAuth 不查 DB（auth.middleware），
 * 故不需 DB；Redis 三變數清空避免本機 .env 建 BullMQ 連線。
 */
import request from "supertest";

import {
  expectResponseMatchesSchema,
  loadOpenApi,
  responseSchema,
  validateAgainstSchema,
} from "../../test-helpers/openapi-schema";
import { signAccessToken } from "../utils/jwt.utils";

process.env.REDIS_URL = "";
process.env.REDIS_URI = "";
process.env.REDIS_CONNECTION_STRING = "";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const app = (require("../app") as typeof import("../app")).default;
// YV：spy 目標須在清空 Redis 變數後才載入（同 app），統一經此 helper
// require，避免每處重複 eslint-disable。
// eslint-disable-next-line @typescript-eslint/no-require-imports
const loadModule = <T>(modulePath: string): T => require(modulePath) as T;

const doc = loadOpenApi();
const streamerCookie = `auth_token=${signAccessToken({
  streamerId: "streamer-1",
  twitchUserId: "111",
  displayName: "Streamer",
  role: "streamer",
})}`;

describe("callback 錯誤回應符合 openapi schema（YJ）", () => {
  it("state 不符回 403 AUTH_STATE_INVALID", async () => {
    const res = await request(app).get("/auth/twitch/callback?code=x&state=y");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("AUTH_STATE_INVALID");
    expectResponseMatchesSchema(doc, "get", "/auth/twitch/callback", 403, res.body);
  });

  it("state 相符但缺 code 回 400 AUTH_CODE_MISSING", async () => {
    const res = await request(app)
      .get("/auth/twitch/callback?state=y")
      .set("Cookie", "twitch_auth_state=y");
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("AUTH_CODE_MISSING");
    expectResponseMatchesSchema(doc, "get", "/auth/twitch/callback", 400, res.body);
  });
});

describe("client-error 錯誤回應符合 openapi schema（YJ）", () => {
  it("payload 型別錯誤回 400 VALIDATION_ERROR 帶 details", async () => {
    const res = await request(app).post("/api/client-error").send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expectResponseMatchesSchema(doc, "post", "/api/client-error", 400, res.body);
  });

  it("Content-Type 非 JSON 回 415 UNSUPPORTED_MEDIA_TYPE", async () => {
    const res = await request(app)
      .post("/api/client-error")
      .set("Content-Type", "text/plain")
      .send("hello");
    expect(res.status).toBe(415);
    expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
    expectResponseMatchesSchema(doc, "post", "/api/client-error", 415, res.body);
  });

  it("payload 超過 16kb 回 413 PAYLOAD_TOO_LARGE（全域 handler）", async () => {
    const res = await request(app)
      .post("/api/client-error")
      .send({ boundary: "global", message: "x".repeat(20 * 1024) });
    expect(res.status).toBe(413);
    expect(res.body.code).toBe("PAYLOAD_TOO_LARGE");
    expectResponseMatchesSchema(doc, "post", "/api/client-error", 413, res.body);
  });

  // 第 6 輪審查 ZC：+json 不被 express.json 解析，有 body 卻未解析回
  // 415（與 text/plain 同路），不得當空 body 進 schema 驗證。須排在
  // 429 測試之前，否則 client-error 額度已用完。
  it("Content-Type 為 +json 回 415 UNSUPPORTED_MEDIA_TYPE（ZC）", async () => {
    const res = await request(app)
      .post("/api/client-error")
      .set("Content-Type", "application/vnd.api+json")
      .send(JSON.stringify({ boundary: "global", message: "boom" }));
    expect(res.status).toBe(415);
    expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
    expectResponseMatchesSchema(doc, "post", "/api/client-error", 415, res.body);
  });

  it("超過每 key 20 次/分回 429 RATE_LIMITED", async () => {
    let res = await request(app)
      .post("/api/client-error")
      .send({ boundary: "global", message: "boom" });
    for (let i = 0; i < 30 && res.status !== 429; i++) {
      res = await request(app)
        .post("/api/client-error")
        .send({ boundary: "global", message: "boom" });
    }
    expect(res.status).toBe(429);
    expect(res.body.code).toBe("RATE_LIMITED");
    expectResponseMatchesSchema(doc, "post", "/api/client-error", 429, res.body);
  });
});

describe("stream-hourly / pref 400 符合 openapi schema（YJ）", () => {
  it("stream-hourly 缺 sessionId/date 回 400 BAD_REQUEST", async () => {
    const res = await request(app).get(
      "/api/streamer/00000000-0000-4000-8000-000000000000/stream-hourly"
    );
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(
      doc,
      "get",
      "/api/streamer/{streamerId}/stream-hourly",
      400,
      res.body
    );
  });

  it("pref/status 未知欄位回 400 VALIDATION_ERROR", async () => {
    const res = await request(app)
      .patch("/api/viewer/pref/status")
      .set("Cookie", streamerCookie)
      .send({ unknownField: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expectResponseMatchesSchema(doc, "patch", "/api/viewer/pref/status", 400, res.body);
  });

  it("opt-all 帶 body 欄位回 400 VALIDATION_ERROR", async () => {
    const res = await request(app)
      .post("/api/viewer/pref/opt-all")
      .set("Cookie", streamerCookie)
      .send({ enabled: false });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expectResponseMatchesSchema(doc, "post", "/api/viewer/pref/opt-all", 400, res.body);
  });
});

// 第 6 輪審查 ZC：strict 空物件端點帶 +json body 以前被當空 body
// 放行——DELETE privacy/messages 帶 channelId 會刪全部（不可逆）、
// opt-all 帶 enabled=false 會全同意。真 app 鎖定回 415 不進 handler
// （415 屬 info 共通規則、不逐操作文件化，故不驗 response schema）。
describe("+json body 不得繞過 strict 空物件 schema（ZC）", () => {
  it("DELETE privacy/messages 帶 +json channelId 回 415，不刪全部", async () => {
    const res = await request(app)
      .delete("/api/viewer/privacy/messages")
      .set("Cookie", streamerCookie)
      .set("Content-Type", "application/vnd.api+json")
      .send(JSON.stringify({ channelId: "00000000-0000-4000-8000-000000000000" }));
    expect(res.status).toBe(415);
    expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
  });

  it("opt-all 帶 +json enabled=false 回 415，不全同意", async () => {
    const res = await request(app)
      .post("/api/viewer/pref/opt-all")
      .set("Cookie", streamerCookie)
      .set("Content-Type", "application/vnd.api+json")
      .send(JSON.stringify({ enabled: false }));
    expect(res.status).toBe(415);
    expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
  });
});

describe("revenue export 400 三分支符合 RevenueExportErrorResponse（YJ）", () => {
  it.each([
    ["format=xml", false],
    ["format=csv&days=9999", false],
    ["format=pdf&days=91", true],
  ])("export?%s 回 400 BAD_REQUEST（suggestion=%s）", async (query, hasSuggestion) => {
    const res = await request(app)
      .get(`/api/streamer/revenue/export?${query}`)
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("BAD_REQUEST");
    expect("suggestion" in res.body).toBe(hasSuggestion);
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/export", 400, res.body);
  });
});

// YV：不帶 streamerId 的合法 token（role streamer 過 requireAuth
// 角色檢查，但 templates/revenue 的 streamer 檢查回 403）。
const noStreamerCookie = `auth_token=${signAccessToken({
  twitchUserId: "222",
  displayName: "NoStreamer",
  role: "streamer",
})}`;

describe("settings/templates/games 錯誤回應符合 openapi schema（YV）", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ["get", "/api/streamer/templates", "/api/streamer/templates", undefined],
    [
      "post",
      "/api/streamer/templates",
      "/api/streamer/templates",
      { templateName: "t", title: "x" },
    ],
    ["put", "/api/streamer/templates/tpl-1", "/api/streamer/templates/{id}", { title: "x" }],
    ["delete", "/api/streamer/templates/tpl-1", "/api/streamer/templates/{id}", undefined],
    ["post", "/api/streamer/settings", "/api/streamer/settings", { title: "x" }],
  ] as const)("%s %s 無 streamerId 回 403 FORBIDDEN", async (method, url, pathName, body) => {
    let req = request(app)[method](url).set("Cookie", noStreamerCookie);
    if (body) req = req.send(body);
    const res = await req;
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("FORBIDDEN");
    expectResponseMatchesSchema(doc, method, pathName, 403, res.body);
  });

  it.each([
    ["post", "/api/streamer/settings", "/api/streamer/settings", {}],
    ["post", "/api/streamer/templates", "/api/streamer/templates", {}],
    ["put", "/api/streamer/templates/tpl-1", "/api/streamer/templates/{id}", {}],
  ] as const)("%s %s body 不合法回 400 VALIDATION_ERROR", async (method, url, pathName, body) => {
    const res = await request(app)[method](url).set("Cookie", streamerCookie).send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expectResponseMatchesSchema(doc, method, pathName, 400, res.body);
  });

  it("games/search q 超長回 400 VALIDATION_ERROR", async () => {
    const res = await request(app)
      .get(`/api/streamer/games/search?q=${"a".repeat(101)}`)
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expectResponseMatchesSchema(doc, "get", "/api/streamer/games/search", 400, res.body);
  });

  it("games/search 上游失敗回 502 GAME_SEARCH_UNAVAILABLE（BadGateway 元件）", async () => {
    const { twurpleAuthService } = loadModule<typeof import("../services/twurple-auth.service")>(
      "../services/twurple-auth.service"
    );
    jest
      .spyOn(twurpleAuthService, "getAppAuthProvider")
      .mockRejectedValue(new Error("missing credentials"));
    const res = await request(app)
      .get("/api/streamer/games/search?q=zelda")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(502);
    expect(res.body.code).toBe("GAME_SEARCH_UNAVAILABLE");
    expectResponseMatchesSchema(doc, "get", "/api/streamer/games/search", 502, res.body);
  });

  it.each([
    ["put", { title: "x" }],
    ["delete", undefined],
  ] as const)("%s templates/{id} 不存在回 404 TEMPLATE_NOT_FOUND", async (method, body) => {
    const { templateService } = loadModule<typeof import("../modules/streamer/template.service")>(
      "../modules/streamer/template.service"
    );
    if (method === "put") {
      jest.spyOn(templateService, "update").mockResolvedValue(null);
    } else {
      jest.spyOn(templateService, "delete").mockResolvedValue(false);
    }
    let req = request(app)[method]("/api/streamer/templates/tpl-404").set("Cookie", streamerCookie);
    if (body) req = req.send(body);
    const res = await req;
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("TEMPLATE_NOT_FOUND");
    expectResponseMatchesSchema(doc, method, "/api/streamer/templates/{id}", 404, res.body);
  });
});

describe("revenue 五 GET 錯誤回應符合 openapi schema（YV）", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    "/api/streamer/revenue/overview",
    "/api/streamer/revenue/subscriptions",
    "/api/streamer/revenue/bits",
    "/api/streamer/revenue/top-supporters",
    "/api/streamer/revenue/export",
  ])("GET %s 無 streamerId 回 403 FORBIDDEN（requireStreamer）", async (url) => {
    const res = await request(app).get(url).set("Cookie", noStreamerCookie);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("FORBIDDEN");
    expectResponseMatchesSchema(doc, "get", url, 403, res.body);
  });

  it.each([
    ["/api/streamer/revenue/subscriptions?days=0", "/api/streamer/revenue/subscriptions"],
    ["/api/streamer/revenue/bits?days=abc", "/api/streamer/revenue/bits"],
    ["/api/streamer/revenue/top-supporters?limit=0", "/api/streamer/revenue/top-supporters"],
  ])("GET %s 參數不合法回 400 BAD_REQUEST", async (url, pathName) => {
    const res = await request(app).get(url).set("Cookie", streamerCookie);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(doc, "get", pathName, 400, res.body);
  });

  it.each([
    ["getSubscriptionStats", "/api/streamer/revenue/subscriptions"],
    ["getBitsStats", "/api/streamer/revenue/bits"],
  ] as const)("GET %s 查詢逾時回 504 QUERY_TIMEOUT", async (methodName, url) => {
    const { revenueService } = loadModule<typeof import("../modules/streamer/revenue.service")>(
      "../modules/streamer/revenue.service"
    );
    jest.spyOn(revenueService, methodName).mockRejectedValue(new Error("QUERY_TIMEOUT"));
    const res = await request(app).get(url).set("Cookie", streamerCookie);
    expect(res.status).toBe(504);
    expect(res.body.code).toBe("QUERY_TIMEOUT");
    expectResponseMatchesSchema(doc, "get", url, 504, res.body);
  });

  it("export PDF 分支查詢逾時回 504 QUERY_TIMEOUT", async () => {
    const { revenueService } = loadModule<typeof import("../modules/streamer/revenue.service")>(
      "../modules/streamer/revenue.service"
    );
    jest
      .spyOn(revenueService, "getSubscriptionStats")
      .mockRejectedValue(new Error("QUERY_TIMEOUT"));
    jest.spyOn(revenueService, "getBitsStats").mockResolvedValue([]);
    jest.spyOn(revenueService, "getRevenueOverview").mockRejectedValue(new Error("QUERY_TIMEOUT"));
    const res = await request(app)
      .get("/api/streamer/revenue/export?format=pdf&days=30")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(504);
    expect(res.body.code).toBe("QUERY_TIMEOUT");
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/export", 504, res.body);
  });
});

describe("admin tokens 400/404 兩形狀符合 openapi schema（YV）", () => {
  const originalAllowlist = process.env.ADMIN_TWITCH_USER_IDS;
  const adminCookie = `auth_token=${signAccessToken({
    streamerId: "streamer-1",
    twitchUserId: "999",
    displayName: "Admin",
    role: "streamer",
  })}`;
  const validUuid = "00000000-0000-4000-8000-000000000001";

  beforeEach(() => {
    // requireAdmin 每次請求讀 env 白名單（auth.middleware）
    process.env.ADMIN_TWITCH_USER_IDS = "999";
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalAllowlist === undefined) {
      delete process.env.ADMIN_TWITCH_USER_IDS;
    } else {
      process.env.ADMIN_TWITCH_USER_IDS = originalAllowlist;
    }
  });

  it.each([
    [
      "post",
      "/api/admin/tokens/not-a-uuid/validate",
      "/api/admin/tokens/{tokenId}/validate",
      undefined,
    ],
    [
      "patch",
      `/api/admin/tokens/${validUuid}/status`,
      "/api/admin/tokens/{tokenId}/status",
      { status: "bogus" },
    ],
  ] as const)(
    "%s %s 驗證失敗回 400 Error 形狀（anyOf 第一分支）",
    async (method, url, pathName, body) => {
      let req = request(app)[method](url).set("Cookie", adminCookie);
      if (body) req = req.send(body);
      const res = await req;
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(res.body).not.toHaveProperty("success");
      expectResponseMatchesSchema(doc, method, pathName, 400, res.body);
      // YV 辯論條件：anyOf 會放行 Admin 形狀，故另直接以 Error
      // schema 驗真回應，保留驗證層形狀的偵測力。
      expect(validateAgainstSchema(doc, { $ref: "#/components/schemas/Error" }, res.body)).toEqual(
        []
      );
    }
  );

  it("變異自測：Admin 形狀對 Error schema 紅、對 400 anyOf 綠；刪 code 兩分支都紅", () => {
    const adminShape = { success: false, error: "tokenId is required", code: "BAD_REQUEST" };
    expect(
      validateAgainstSchema(doc, { $ref: "#/components/schemas/Error" }, adminShape).length
    ).toBeGreaterThan(0);
    const schema = responseSchema(doc, "post", "/api/admin/tokens/{tokenId}/validate", 400);
    expect(validateAgainstSchema(doc, schema, adminShape)).toEqual([]);
    const { code: _code, ...withoutCode } = adminShape;
    expect(validateAgainstSchema(doc, schema, withoutCode).length).toBeGreaterThan(0);
  });

  it("POST tokens/{tokenId}/validate 不存在回 404 AdminErrorResponse", async () => {
    const job = loadModule<typeof import("../jobs/validate-tokens.job")>(
      "../jobs/validate-tokens.job"
    );
    jest.spyOn(job, "validateSingleToken").mockResolvedValue({
      isValid: false,
      status: "invalid",
      message: "Token not found",
      notFound: true,
    });
    const res = await request(app)
      .post(`/api/admin/tokens/${validUuid}/validate`)
      .set("Cookie", adminCookie);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, code: "TOKEN_NOT_FOUND" });
    expectResponseMatchesSchema(doc, "post", "/api/admin/tokens/{tokenId}/validate", 404, res.body);
    const schema = responseSchema(doc, "post", "/api/admin/tokens/{tokenId}/validate", 404);
    expect(
      validateAgainstSchema(doc, schema, { ...res.body, success: true }).length
    ).toBeGreaterThan(0);
  });

  it("PATCH tokens/{tokenId}/status 不存在回 404 AdminErrorResponse（P2025）", async () => {
    const { tokenValidationService } = loadModule<
      typeof import("../services/token-validation.service")
    >("../services/token-validation.service");
    jest
      .spyOn(tokenValidationService, "markTokenStatus")
      .mockRejectedValue(Object.assign(new Error("not found"), { code: "P2025" }));
    const res = await request(app)
      .patch(`/api/admin/tokens/${validUuid}/status`)
      .set("Cookie", adminCookie)
      .send({ status: "revoked" });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, code: "TOKEN_NOT_FOUND" });
    expectResponseMatchesSchema(doc, "patch", "/api/admin/tokens/{tokenId}/status", 404, res.body);
  });
});
