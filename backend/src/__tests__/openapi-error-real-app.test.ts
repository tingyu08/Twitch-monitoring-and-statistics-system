/**
 * 第 6 輪審查 YJ：非 401 無 body schema 錯誤回應的真回應驗證
 * （與 401 全掃分檔，限流額度分開）。涵蓋 callback 400/403、
 * client-error 400/413/415/429（413 由全域 error handler 產生，
 * 必須真 app）、stream-hourly 400、pref/opt-all 400、revenue
 * export 400 三分支（PDF 超限帶 suggestion，RevenueExportErrorResponse）。
 * token 不帶 viewerId 時 requireAuth 不查 DB（auth.middleware），
 * 故不需 DB；Redis 三變數清空避免本機 .env 建 BullMQ 連線。
 */
import request from "supertest";

import { expectResponseMatchesSchema, loadOpenApi } from "../../test-helpers/openapi-schema";
import { signAccessToken } from "../utils/jwt.utils";

process.env.REDIS_URL = "";
process.env.REDIS_URI = "";
process.env.REDIS_CONNECTION_STRING = "";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const app = (require("../app") as typeof import("../app")).default;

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
