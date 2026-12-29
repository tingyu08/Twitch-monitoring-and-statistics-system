/**
 * 非 401 無 body schema 錯誤回應的真回應驗證
 * （與 401 全掃分檔，限流額度分開）。涵蓋 callback 400/403、
 * client-error 400/413/415/429（413 由全域 error handler 產生，
 * 必須真 app）、stream-hourly 400、pref/opt-all 400、revenue
 * export 400 各分支（PDF 超限帶 suggestion、未知參數帶 details，
 * 改 Error/RevenueExportErrorResponse anyOf 兩形狀）。
 * 再加 settings/templates/games、revenue 五 GET、admin tokens
 * 新文件化 26 筆的真回應（403 用不帶 streamerId 的合法 token、
 * 404/502/504 在 service 邊界 spy，其餘 handler 真跑）。
 * 再加 viewer 23、streamer/me 12、公開 streamer 7 共 42 筆
 * （viewer token 帶 viewerId 不帶 tokenVersion 不查 DB；404/503
 * 在 prisma/service 邊界 spy，轉換與組裝走真程式）。
 * 再加 strict 驗證新文件化 400 九筆（me videos/clips、templates
 * DELETE、revenue sync、queues/failed、performance/monitoring
 * reset、tokens 批次兩操作）真回應；未知參數在 handler/limiter
 * 前被擋，不吃額度、不執行操作。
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
import { TimeoutError } from "../utils/timeout.utils";

process.env.ENABLE_MONITORING = "true"; // monitoring/reset 條件掛載，建構時讀
process.env.REDIS_URL = "";
process.env.REDIS_URI = "";
process.env.REDIS_CONNECTION_STRING = "";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const app = (require("../app") as typeof import("../app")).default;
// spy 目標須在清空 Redis 變數後才載入（同 app），統一經此 helper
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

  // +json 不被 express.json 解析，有 body 卻未解析回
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

// strict 空物件端點帶 +json body 以前被當空 body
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

// consent/pref/privacy 改狀態端點補 strict query——
// 參數放錯到 query 以前靜默忽略照樣執行（opt-all?enabled=false 全同意、
// delete-account?confirm=false 照排刪帳、cancel-deletion 原本連 body
// 都不驗）。真 app 鎖定回 400 VALIDATION_ERROR 不進 handler（400 已
// 於文件化，改回 expectResponseMatchesSchema 驗真回應）。
// handler 自己也會回 400 BAD_REQUEST，故必須斷言 code。
describe("誤用 query 不得靜默忽略（ZG）", () => {
  const expectValidationError = (method: string, pathName: string, body: unknown) => {
    expect(body).toMatchObject({ code: "VALIDATION_ERROR" });
    expectResponseMatchesSchema(doc, method, pathName, 400, body);
  };

  it("opt-all?enabled=false 回 400，不全同意", async () => {
    const res = await request(app)
      .post("/api/viewer/pref/opt-all?enabled=false")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expectResponseMatchesSchema(doc, "post", "/api/viewer/pref/opt-all", 400, res.body);
  });

  it("consent?consentVersion=2 配合法 body 回 400，不寫版本 1", async () => {
    const res = await request(app)
      .post("/api/viewer/consent?consentVersion=2")
      .set("Cookie", streamerCookie)
      .send({ consented: true });
    expect(res.status).toBe(400);
    expectValidationError("post", "/api/viewer/consent", res.body);
  });

  it("pref/status?collectChatMessages=false 配合法 body 回 400，不假撤回", async () => {
    const res = await request(app)
      .patch("/api/viewer/pref/status?collectChatMessages=false")
      .set("Cookie", streamerCookie)
      .send({ collectInteractions: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expectResponseMatchesSchema(doc, "patch", "/api/viewer/pref/status", 400, res.body);
  });

  it("privacy/settings?pauseCollection=false 配合法 body 回 400", async () => {
    const res = await request(app)
      .put("/api/viewer/privacy/settings?pauseCollection=false")
      .set("Cookie", streamerCookie)
      .send({ pauseCollection: true });
    expect(res.status).toBe(400);
    expectValidationError("put", "/api/viewer/privacy/settings", res.body);
  });

  it.each([
    ["/api/viewer/privacy/export?format=pdf", "/api/viewer/privacy/export", undefined],
    [
      "/api/viewer/privacy/delete-account?confirm=false",
      "/api/viewer/privacy/delete-account",
      undefined,
    ],
    [
      "/api/viewer/privacy/cancel-deletion?confirm=false",
      "/api/viewer/privacy/cancel-deletion",
      undefined,
    ],
    [
      "/api/viewer/privacy/cancel-deletion",
      "/api/viewer/privacy/cancel-deletion",
      { confirm: false },
    ],
  ])("POST %s 回 400 VALIDATION_ERROR，不進 handler", async (url, pathName, body) => {
    let req = request(app).post(url).set("Cookie", streamerCookie);
    if (body) req = req.send(body);
    const res = await req;
    expect(res.status).toBe(400);
    expectValidationError("post", pathName, res.body);
  });

  it.each([
    ["query", "?before=2026-01-01", undefined],
    ["body", "", { before: "2026-01-01" }],
  ])(
    "DELETE privacy/messages/:channelId 帶 %s before 回 400，不刪全部",
    async (_kind, query, body) => {
      let req = request(app)
        .delete(`/api/viewer/privacy/messages/00000000-0000-4000-8000-000000000000${query}`)
        .set("Cookie", streamerCookie);
      if (body) req = req.send(body);
      const res = await req;
      expect(res.status).toBe(400);
      expectValidationError("delete", "/api/viewer/privacy/messages/{channelId}", res.body);
    }
  );

  it("games/search?query=foo 回 400，不靜默回空結果", async () => {
    const res = await request(app)
      .get("/api/streamer/games/search?query=foo")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expectResponseMatchesSchema(doc, "get", "/api/streamer/games/search", 400, res.body);
  });
});

describe("revenue export 400 各分支符合 anyOf 兩形狀（YJ/ZO）", () => {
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

  // strict query 未知參數回 VALIDATION_ERROR 帶 details，
  // 舊 RevenueExportErrorResponse 單形狀容不下 details，改 anyOf。
  it("export?fromat=pdf 未知參數回 400 VALIDATION_ERROR 帶 details", async () => {
    const res = await request(app)
      .get("/api/streamer/revenue/export?fromat=pdf")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(Array.isArray(res.body.details)).toBe(true);
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/export", 400, res.body);
  });

  it("變異自測：anyOf 兩形狀皆過，suggestion+details 同帶與缺 code 都紅（ZO）", () => {
    const schema = responseSchema(doc, "get", "/api/streamer/revenue/export", 400);
    expect(
      validateAgainstSchema(doc, schema, { error: "x", code: "BAD_REQUEST", suggestion: "y" })
    ).toEqual([]);
    expect(
      validateAgainstSchema(doc, schema, {
        error: "x",
        code: "VALIDATION_ERROR",
        details: [{ path: "", message: "Unrecognized key" }],
      })
    ).toEqual([]);
    expect(validateAgainstSchema(doc, schema, { error: "x", code: "BAD_REQUEST" })).toEqual([]);
    expect(
      validateAgainstSchema(doc, schema, {
        error: "x",
        code: "BAD_REQUEST",
        suggestion: "y",
        details: [],
      }).length
    ).toBeGreaterThan(0);
    expect(validateAgainstSchema(doc, schema, { error: "x" }).length).toBeGreaterThan(0);
  });
});

// 不帶 streamerId 的合法 token（role streamer 過 requireAuth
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
    ["/api/streamer/revenue/top-supporters?days=0", "/api/streamer/revenue/top-supporters"],
  ])("GET %s 參數不合法回 400 BAD_REQUEST", async (url, pathName) => {
    const res = await request(app).get(url).set("Cookie", streamerCookie);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(doc, "get", pathName, 400, res.body);
  });

  it.each([
    ["getSubscriptionStats", "/api/streamer/revenue/subscriptions"],
    ["getBitsStats", "/api/streamer/revenue/bits"],
    // top-supporters 新增外層逾時與 504 文件化
    ["getTopSupporters", "/api/streamer/revenue/top-supporters"],
  ] as const)("GET %s 查詢逾時回 504 QUERY_TIMEOUT", async (methodName, url) => {
    const { revenueService } = loadModule<typeof import("../modules/streamer/revenue.service")>(
      "../modules/streamer/revenue.service"
    );
    jest
      .spyOn(revenueService, methodName)
      .mockRejectedValue(new TimeoutError("QUERY_TIMEOUT", 20000, "QUERY_TIMEOUT"));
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
      .mockRejectedValue(new TimeoutError("QUERY_TIMEOUT", 20000, "QUERY_TIMEOUT"));
    jest.spyOn(revenueService, "getBitsStats").mockResolvedValue([]);
    jest
      .spyOn(revenueService, "getRevenueOverview")
      .mockRejectedValue(new TimeoutError("QUERY_TIMEOUT", 20000, "QUERY_TIMEOUT"));
    const res = await request(app)
      .get("/api/streamer/revenue/export?format=pdf&days=30")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(504);
    expect(res.body.code).toBe("QUERY_TIMEOUT");
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/export", 504, res.body);
  });

  // CSV 分支資料查詢逾時同回 504（spy 匯出 service 邊界，
  // controller 外層 catch 分支真跑；streamer-1 匯出計入限流
  // 本檔共 5 次、低於 10 次/15 分上限）
  it("export CSV 分支查詢逾時回 504 QUERY_TIMEOUT", async () => {
    const exportService = loadModule<typeof import("../modules/streamer/revenue-export.service")>(
      "../modules/streamer/revenue-export.service"
    );
    jest
      .spyOn(exportService, "getRevenueCsvExportData")
      .mockRejectedValue(new TimeoutError("QUERY_TIMEOUT", 20000, "QUERY_TIMEOUT"));
    const res = await request(app)
      .get("/api/streamer/revenue/export?format=csv&days=30")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(504);
    expect(res.body.code).toBe("QUERY_TIMEOUT");
    expectResponseMatchesSchema(doc, "get", "/api/streamer/revenue/export", 504, res.body);
  });
});

describe("admin tokens 400 Error／404 Admin 形狀符合 openapi schema（YV/ZI）", () => {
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
  ] as const)("%s %s 驗證失敗回 400 Error 形狀", async (method, url, pathName, body) => {
    let req = request(app)[method](url).set("Cookie", adminCookie);
    if (body) req = req.send(body);
    const res = await req;
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expect(res.body).not.toHaveProperty("success");
    expectResponseMatchesSchema(doc, method, pathName, 400, res.body);
  });

  it("變異自測：400 schema 只認 Error 形狀，Admin 形狀與缺 code 都紅（ZI）", () => {
    const schema = responseSchema(doc, "post", "/api/admin/tokens/{tokenId}/validate", 400);
    const errorShape = { error: "Validation Error", code: "VALIDATION_ERROR" };
    expect(validateAgainstSchema(doc, schema, errorShape)).toEqual([]);
    const { code: _code, ...withoutCode } = errorShape;
    expect(validateAgainstSchema(doc, schema, withoutCode).length).toBeGreaterThan(0);
    const adminShape = { success: false, error: "tokenId is required", code: "BAD_REQUEST" };
    expect(validateAgainstSchema(doc, schema, adminShape).length).toBeGreaterThan(0);
  });

  it("POST tokens/{tokenId}/validate 不存在回 404 AdminErrorResponse", async () => {
    const { tokenValidationService } = loadModule<
      typeof import("../services/token-validation.service")
    >("../services/token-validation.service");
    jest.spyOn(tokenValidationService, "validateAndUpdateToken").mockResolvedValue({
      isValid: false,
      status: "invalid",
      message: "Token not found",
      notFound: true,
      shouldRetry: false,
      transient: false,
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

// viewer token 帶 viewerId、不帶 tokenVersion（requireAuth 不查
// DB）；privacy handler 以 twitchUserId 查 snapshot，spy 該邊界。
const viewerCookie = `auth_token=${signAccessToken({
  viewerId: "viewer-1",
  twitchUserId: "333",
  displayName: "Viewer",
  role: "streamer",
})}`;
const validChannelId = "00000000-0000-4000-8000-0000000000aa";

function spyViewerSnapshot(): void {
  const snapshot = loadModule<typeof import("../services/viewer-auth-snapshot.service")>(
    "../services/viewer-auth-snapshot.service"
  );
  jest.spyOn(snapshot, "getViewerAuthSnapshotByTwitchUserId").mockResolvedValue({
    id: "viewer-1",
    twitchUserId: "333",
    tokenVersion: 0,
    consentedAt: null,
    consentVersion: null,
    isAnonymized: false,
    collectionPaused: false,
    privacyConsent: null,
  });
}

function loadPrisma() {
  return loadModule<typeof import("../db/prisma")>("../db/prisma").prisma;
}

describe("viewer 錯誤回應符合 openapi schema（ZD）", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("channel-detail days 不合法回 400、無 viewer 身分回 403", async () => {
    const bad = await request(app)
      .get(`/api/viewer/channel-detail/${validChannelId}?days=0`)
      .set("Cookie", viewerCookie);
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(
      doc,
      "get",
      "/api/viewer/channel-detail/{channelId}",
      400,
      bad.body
    );

    const forbidden = await request(app)
      .get(`/api/viewer/channel-detail/${validChannelId}`)
      .set("Cookie", noStreamerCookie);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe("FORBIDDEN");
    expectResponseMatchesSchema(
      doc,
      "get",
      "/api/viewer/channel-detail/{channelId}",
      403,
      forbidden.body
    );
  });

  it("message-stats 日期不合法回 400、非本人回 403、頻道不存在回 404", async () => {
    const base = `/api/viewer/viewer-1/channels/${validChannelId}/message-stats`;
    const pathName = "/api/viewer/{viewerId}/channels/{channelId}/message-stats";
    const bad = await request(app).get(`${base}?startDate=bad`).set("Cookie", viewerCookie);
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(doc, "get", pathName, 400, bad.body);

    const forbidden = await request(app)
      .get(`/api/viewer/other-viewer/channels/${validChannelId}/message-stats`)
      .set("Cookie", viewerCookie);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe("FORBIDDEN");
    expectResponseMatchesSchema(doc, "get", pathName, 403, forbidden.body);

    jest.spyOn(loadPrisma().channel, "findUnique").mockResolvedValue(null as never);
    const missing = await request(app).get(base).set("Cookie", viewerCookie);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("CHANNEL_NOT_FOUND");
    expectResponseMatchesSchema(doc, "get", pathName, 404, missing.body);
  });

  it("lifetime-stats channelId 格式不合法回 400、非本人回 403、頻道不存在回 404", async () => {
    const pathName = "/api/viewer/{viewerId}/channels/{channelId}/lifetime-stats";
    const bad = await request(app)
      .get("/api/viewer/viewer-1/channels/bad!id/lifetime-stats")
      .set("Cookie", viewerCookie);
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(doc, "get", pathName, 400, bad.body);

    const forbidden = await request(app)
      .get(`/api/viewer/other-viewer/channels/${validChannelId}/lifetime-stats`)
      .set("Cookie", viewerCookie);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe("FORBIDDEN");
    expectResponseMatchesSchema(doc, "get", pathName, 403, forbidden.body);

    const prisma = loadPrisma();
    jest.spyOn(prisma.viewerPrivacyConsent, "findUnique").mockResolvedValue(null as never);
    jest.spyOn(prisma.viewerChannelLifetimeStats, "findUnique").mockResolvedValue(null as never);
    jest.spyOn(prisma.channel, "findUnique").mockResolvedValue(null as never);
    const missing = await request(app)
      .get(`/api/viewer/viewer-1/channels/${validChannelId}/lifetime-stats`)
      .set("Cookie", viewerCookie);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("CHANNEL_NOT_FOUND");
    expectResponseMatchesSchema(doc, "get", pathName, 404, missing.body);
  });

  it.each([
    ["post", "/api/viewer/listen-channels", "/api/viewer/listen-channels", {}],
    ["post", "/api/viewer/dashboard-layout", "/api/viewer/dashboard-layout", {}],
    ["put", "/api/viewer/privacy/settings", "/api/viewer/privacy/settings", {}],
    ["post", "/api/viewer/privacy/export", "/api/viewer/privacy/export", { format: "csv" }],
    [
      "post",
      "/api/viewer/privacy/delete-account",
      "/api/viewer/privacy/delete-account",
      { reason: "x" },
    ],
  ] as const)("%s %s body 不合法回 400 VALIDATION_ERROR", async (method, url, pathName, body) => {
    const res = await request(app)[method](url).set("Cookie", viewerCookie).send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("VALIDATION_ERROR");
    expectResponseMatchesSchema(doc, method, pathName, 400, res.body);
  });

  it("dashboard-layout 儲存時頻道不存在回 404 CHANNEL_NOT_FOUND（P2003 轉換）", async () => {
    jest
      .spyOn(loadPrisma().viewerDashboardLayout, "upsert")
      .mockRejectedValue(Object.assign(new Error("FK violation"), { code: "P2003" }));
    const res = await request(app)
      .post("/api/viewer/dashboard-layout")
      .set("Cookie", viewerCookie)
      .send({ channelId: validChannelId, layout: [] });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("CHANNEL_NOT_FOUND");
    expectResponseMatchesSchema(doc, "post", "/api/viewer/dashboard-layout", 404, res.body);
  });

  it.each([
    ["get", "/api/viewer/dashboard-layout", "/api/viewer/dashboard-layout/{channelId}"],
    ["delete", "/api/viewer/dashboard-layout", "/api/viewer/dashboard-layout/{channelId}"],
    ["delete", "/api/viewer/privacy/messages", "/api/viewer/privacy/messages/{channelId}"],
  ] as const)(
    "%s %s/{channelId} 格式不合法回 400 BAD_REQUEST、非 uuid 回 400 VALIDATION_ERROR",
    async (method, base, pathName) => {
      const badFormat = await request(app)[method](`${base}/bad!id`).set("Cookie", viewerCookie);
      expect(badFormat.status).toBe(400);
      expect(badFormat.body.code).toBe("BAD_REQUEST");
      expectResponseMatchesSchema(doc, method, pathName, 400, badFormat.body);

      const notUuid = await request(app)[method](`${base}/abc`).set("Cookie", viewerCookie);
      expect(notUuid.status).toBe(400);
      expect(notUuid.body.code).toBe("VALIDATION_ERROR");
      expectResponseMatchesSchema(doc, method, pathName, 400, notUuid.body);
    }
  );

  it("privacy/messages 帶 query 回 400 VALIDATION_ERROR、尾斜線回 400 BAD_REQUEST", async () => {
    const withQuery = await request(app)
      .delete(`/api/viewer/privacy/messages?channelId=${validChannelId}`)
      .set("Cookie", viewerCookie);
    expect(withQuery.status).toBe(400);
    expect(withQuery.body.code).toBe("VALIDATION_ERROR");
    expectResponseMatchesSchema(doc, "delete", "/api/viewer/privacy/messages", 400, withQuery.body);

    const trailingSlash = await request(app)
      .delete("/api/viewer/privacy/messages/")
      .set("Cookie", viewerCookie);
    expect(trailingSlash.status).toBe(400);
    expect(trailingSlash.body.code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(
      doc,
      "delete",
      "/api/viewer/privacy/messages",
      400,
      trailingSlash.body
    );
  });

  it("privacy/export 入列失敗回 503 SERVICE_UNAVAILABLE", async () => {
    spyViewerSnapshot();
    const { dataExportService } = loadModule<typeof import("../services/data-export.service")>(
      "../services/data-export.service"
    );
    jest.spyOn(dataExportService, "createExportJob").mockResolvedValue({
      success: true,
      message: "資料匯出任務已建立",
      job: { id: validChannelId, status: "processing", expiresAt: new Date() },
      queued: true,
    } as never);
    const { dataExportQueue } = loadModule<typeof import("../utils/data-export-queue")>(
      "../utils/data-export-queue"
    );
    jest.spyOn(dataExportQueue, "add").mockResolvedValue(null as never);
    // 入列失敗標記改 updateMany 帶 processing 條件（原 spy update）
    const markFailed = jest
      .spyOn(loadPrisma().exportJob, "updateMany")
      .mockResolvedValue({ count: 1 } as never);

    const res = await request(app)
      .post("/api/viewer/privacy/export")
      .set("Cookie", viewerCookie)
      .send({});
    expect(res.status).toBe(503);
    expect(markFailed).toHaveBeenCalledWith({
      where: { id: validChannelId, status: "processing" },
      data: { status: "failed", errorMessage: "匯出系統繁忙，請稍後重新匯出" },
    });
    expect(res.body.code).toBe("SERVICE_UNAVAILABLE");
    expectResponseMatchesSchema(doc, "post", "/api/viewer/privacy/export", 503, res.body);
  });

  it("privacy/export/{jobId} 非 uuid 回 400、不存在回 404、他人任務回 403", async () => {
    const pathName = "/api/viewer/privacy/export/{jobId}";
    const bad = await request(app)
      .get("/api/viewer/privacy/export/abc")
      .set("Cookie", viewerCookie);
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("VALIDATION_ERROR");
    expectResponseMatchesSchema(doc, "get", pathName, 400, bad.body);

    spyViewerSnapshot();
    const findUnique = jest
      .spyOn(loadPrisma().exportJob, "findUnique")
      .mockResolvedValue(null as never);
    const missing = await request(app)
      .get(`/api/viewer/privacy/export/${validChannelId}`)
      .set("Cookie", viewerCookie);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("NOT_FOUND");
    expectResponseMatchesSchema(doc, "get", pathName, 404, missing.body);

    findUnique.mockResolvedValue({ viewerId: "other-viewer" } as never);
    const forbidden = await request(app)
      .get(`/api/viewer/privacy/export/${validChannelId}`)
      .set("Cookie", viewerCookie);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.code).toBe("FORBIDDEN");
    expectResponseMatchesSchema(doc, "get", pathName, 403, forbidden.body);
  });

  it("delete-account 已有待處理請求回 400 BAD_REQUEST 帶 details.scheduledAt", async () => {
    spyViewerSnapshot();
    const scheduledAt = new Date("2027-01-08T00:00:00.000Z");
    jest.spyOn(loadPrisma().viewer, "findUnique").mockResolvedValue({
      id: "viewer-1",
      deletionRequest: {
        id: "req-1",
        viewerId: "viewer-1",
        requestedAt: new Date("2027-01-01T00:00:00.000Z"),
        status: "pending",
        executionScheduledAt: scheduledAt,
        executionStartedAt: null,
      },
    } as never);
    const res = await request(app)
      .post("/api/viewer/privacy/delete-account")
      .set("Cookie", viewerCookie)
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("BAD_REQUEST");
    expect(res.body.details.scheduledAt).toBe(scheduledAt.toISOString());
    expectResponseMatchesSchema(doc, "post", "/api/viewer/privacy/delete-account", 400, res.body);
  });

  it("cancel-deletion 找不到刪除請求回 400 BAD_REQUEST", async () => {
    spyViewerSnapshot();
    jest.spyOn(loadPrisma().deletionRequest, "findUnique").mockResolvedValue(null as never);
    const res = await request(app)
      .post("/api/viewer/privacy/cancel-deletion")
      .set("Cookie", viewerCookie)
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(doc, "post", "/api/viewer/privacy/cancel-deletion", 400, res.body);
  });
});

describe("streamer/me 錯誤回應符合 openapi schema（ZD）", () => {
  it.each([
    "/api/streamer/me/summary",
    "/api/streamer/me/time-series",
    "/api/streamer/me/heatmap",
    "/api/streamer/me/subscription-trend",
    "/api/streamer/me/game-stats",
    "/api/streamer/me/videos",
    "/api/streamer/me/clips",
  ])("GET %s 無 streamerId 回 403 FORBIDDEN", async (url) => {
    const res = await request(app).get(url).set("Cookie", noStreamerCookie);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("FORBIDDEN");
    expectResponseMatchesSchema(doc, "get", url, 403, res.body);
  });

  it.each([
    "/api/streamer/me/summary",
    "/api/streamer/me/time-series",
    "/api/streamer/me/heatmap",
    "/api/streamer/me/subscription-trend",
    "/api/streamer/me/game-stats",
  ])("GET %s range 不合法回 400 BAD_REQUEST", async (url) => {
    const res = await request(app).get(`${url}?range=bogus`).set("Cookie", streamerCookie);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(doc, "get", url, 400, res.body);
  });

  it("GET me/time-series granularity 不合法回 400 BAD_REQUEST", async () => {
    const res = await request(app)
      .get("/api/streamer/me/time-series?granularity=month")
      .set("Cookie", streamerCookie);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(doc, "get", "/api/streamer/me/time-series", 400, res.body);
  });
});

describe("公開 streamer 錯誤回應符合 openapi schema（ZD）", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ["/api/streamer/bad!id/videos", "/api/streamer/{streamerId}/videos"],
    ["/api/streamer/bad!id/clips", "/api/streamer/{streamerId}/clips"],
    ["/api/streamer/bad!id/summary", "/api/streamer/{streamerId}/summary"],
  ])("GET %s channelId 格式不合法回 400 BAD_REQUEST", async (url, pathName) => {
    const res = await request(app).get(url);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("BAD_REQUEST");
    expect(res.body.error).toBe("Invalid channelId");
    expectResponseMatchesSchema(doc, "get", pathName, 400, res.body);
  });

  it.each([
    [
      `/api/streamer/${validChannelId}/game-stats?range=bogus`,
      "/api/streamer/{streamerId}/game-stats",
    ],
    [
      `/api/streamer/${validChannelId}/viewer-trends?range=bogus`,
      "/api/streamer/{streamerId}/viewer-trends",
    ],
    [`/api/streamer/${validChannelId}/summary?range=bogus`, "/api/streamer/{streamerId}/summary"],
  ])("GET %s range 不合法回 400 BAD_REQUEST", async (url, pathName) => {
    const res = await request(app).get(url);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("BAD_REQUEST");
    expectResponseMatchesSchema(doc, "get", pathName, 400, res.body);
  });

  it.each([
    [
      "/api/streamer/00000000-0000-4000-8000-0000000000bb/game-stats",
      "/api/streamer/{streamerId}/game-stats",
    ],
    [
      "/api/streamer/00000000-0000-4000-8000-0000000000cc/viewer-trends",
      "/api/streamer/{streamerId}/viewer-trends",
    ],
  ])("GET %s 頻道不存在回 404 CHANNEL_NOT_FOUND", async (url, pathName) => {
    jest.spyOn(loadPrisma().channel, "findUnique").mockResolvedValue(null as never);
    const res = await request(app).get(url);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("CHANNEL_NOT_FOUND");
    expectResponseMatchesSchema(doc, "get", pathName, 404, res.body);
  });
});

// strict 驗證新文件化 400 九筆真回應（admin 白名單 cookie；
// monitoring/reset 靠檔首 ENABLE_MONITORING 掛載）。
describe("ZO 新文件化 400 真回應符合 openapi schema", () => {
  const originalAllowlist = process.env.ADMIN_TWITCH_USER_IDS;
  const adminCookie = `auth_token=${signAccessToken({
    streamerId: "streamer-1",
    twitchUserId: "999",
    displayName: "Admin",
    role: "streamer",
  })}`;

  beforeEach(() => {
    process.env.ADMIN_TWITCH_USER_IDS = "999";
  });

  afterEach(() => {
    if (originalAllowlist === undefined) {
      delete process.env.ADMIN_TWITCH_USER_IDS;
    } else {
      process.env.ADMIN_TWITCH_USER_IDS = originalAllowlist;
    }
  });

  it.each([
    ["get", "/api/streamer/me/videos?limt=5", "/api/streamer/me/videos", streamerCookie, undefined],
    ["get", "/api/streamer/me/clips?limt=5", "/api/streamer/me/clips", streamerCookie, undefined],
    [
      "delete",
      "/api/streamer/templates/tpl-1?confirm=false",
      "/api/streamer/templates/{id}",
      streamerCookie,
      undefined,
    ],
    [
      "post",
      "/api/streamer/revenue/sync?dryRun=true",
      "/api/streamer/revenue/sync",
      streamerCookie,
      undefined,
    ],
    [
      "get",
      "/api/admin/performance/queues/failed?limt=5",
      "/api/admin/performance/queues/failed",
      adminCookie,
      undefined,
    ],
    [
      "post",
      "/api/admin/performance/reset?dryRun=true",
      "/api/admin/performance/reset",
      adminCookie,
      undefined,
    ],
    [
      "post",
      "/api/admin/tokens/validate-all?dryRun=true",
      "/api/admin/tokens/validate-all",
      adminCookie,
      undefined,
    ],
    [
      "post",
      "/api/admin/tokens/recover-invalid",
      "/api/admin/tokens/recover-invalid",
      adminCookie,
      { dryRun: true },
    ],
    ["post", "/api/monitoring/reset?dryRun=true", "/api/monitoring/reset", adminCookie, undefined],
  ] as const)(
    "%s %s 未知參數回 400 VALIDATION_ERROR",
    async (method, url, pathName, cookie, body) => {
      let req = request(app)[method](url).set("Cookie", cookie);
      if (body) req = req.send(body);
      const res = await req;
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expectResponseMatchesSchema(doc, method, pathName, 400, res.body);
    }
  );
});
