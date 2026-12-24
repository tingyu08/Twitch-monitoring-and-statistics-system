import request from "supertest";

// 第 6 輪審查 BK N1：對 app.ts 真實掛載的全域 error handler 斷言。
// 把 /api/health 換成會丟錯的測試 router，才能打到 5xx 與自訂 4xx 路徑；
// body-parser 的 400/413 則直接走真實的全域 JSON 解析器。
jest.mock("../modules/admin/health.routes", () => {
  const { Router: MockRouter } = jest.requireActual<typeof import("express")>("express");
  const router = MockRouter();
  router.get("/boom", (_req, _res, next) => next(new Error("secret internal detail")));
  router.get("/viewers/:viewerId/channels/:channelId/boom", (_req, _res, next) =>
    next(new Error("id path boom"))
  );
  router.get("/teapot", (_req, _res, next) =>
    next(Object.assign(new Error("leaky 4xx detail"), { status: 418, expose: true }))
  );
  router.get("/unexposed-4xx", (_req, _res, next) =>
    next(Object.assign(new Error("not exposed"), { statusCode: 404, expose: false }))
  );
  return { healthRoutes: router };
});

import app from "../app";
import { logger } from "../utils/logger";

describe("global error handler (第 6 輪審查 BK N1)", () => {
  const originalEnv = process.env.NODE_ENV;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    errorSpy = jest.spyOn(logger, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorSpy.mockRestore();
    process.env.NODE_ENV = originalEnv;
  });

  it("returns 400 Invalid JSON for malformed JSON bodies", async () => {
    const response = await request(app)
      .post("/api/extension/heartbeat")
      .set("Content-Type", "application/json")
      .send('{"channelName": ');

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "Invalid JSON" });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  // UU：/api/eventsub 必須跳過全域 JSON 解析，raw body 留給 Twurple 驗簽；
  // 壞 JSON 打到該路徑不可被解析器以 400 Invalid JSON 攔下（無 handler 時 404）
  it("does not JSON-parse EventSub webhook bodies (UU)", async () => {
    const response = await request(app)
      .post("/api/eventsub/event/stream.online.b1")
      .set("Content-Type", "application/json")
      .send('{"channelName": ');

    expect(response.status).not.toBe(400);
    expect(response.body).not.toEqual({ error: "Invalid JSON" });
  });

  it("returns 413 Payload too large for oversized JSON bodies", async () => {
    const response = await request(app)
      .post("/api/extension/heartbeat")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ blob: "x".repeat(2 * 1024 * 1024) }));

    expect(response.status).toBe(413);
    expect(response.body).toEqual({ error: "Payload too large" });
  });

  it("keeps other exposed 4xx status codes with a generic message", async () => {
    const response = await request(app).get("/api/health/teapot");

    expect(response.status).toBe(418);
    expect(response.body).toEqual({ error: "I'm a Teapot" });
    expect(JSON.stringify(response.body)).not.toContain("leaky");
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("treats non-exposed errors as 500 and logs them", async () => {
    process.env.NODE_ENV = "production";
    const response = await request(app).get("/api/health/unexposed-4xx");

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal Server Error" });
    expect(errorSpy).toHaveBeenCalled();
  });

  it("logs 5xx errors and hides details outside development", async () => {
    process.env.NODE_ENV = "production";
    const response = await request(app).get("/api/health/boom");

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ error: "Internal Server Error" });
    expect(errorSpy).toHaveBeenCalledWith(
      "APP",
      expect.stringContaining("GET"),
      expect.objectContaining({ message: "secret internal detail" })
    );
  });

  // 第 6 輪審查 ER：unhandled error log 不得含原始 viewerId/channelId 或 query
  it("logs a normalized path without raw ids for unhandled errors", async () => {
    process.env.NODE_ENV = "production";
    const viewerId = "3f2b8c1e-9a4d-4e7f-8b21-6c5d0e9f1a2b";
    const channelId = "a1b2c3d4-e5f6-4a7b-9c8d-0e1f2a3b4c5d";
    const response = await request(app).get(
      `/api/health/viewers/${viewerId}/channels/${channelId}/boom?token=leak`
    );

    expect(response.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledWith(
      "APP",
      "Unhandled error on GET /api/health/viewers/:id/channels/:id/boom",
      expect.objectContaining({ message: "id path boom" })
    );
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).not.toContain(viewerId);
    expect(logged).not.toContain(channelId);
    expect(logged).not.toContain("token=leak");
  });

  it("keeps message and stack for 5xx in development", async () => {
    process.env.NODE_ENV = "development";
    const response = await request(app).get("/api/health/boom");

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({
      error: "Internal Server Error",
      message: "secret internal detail",
    });
    expect(typeof response.body.stack).toBe("string");
    expect(errorSpy).toHaveBeenCalled();
  });
});
