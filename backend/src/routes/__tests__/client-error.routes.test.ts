/**
 * client-error.routes.ts 測試（第 6 輪審查 VV，ERR-1）
 * 前端 render 錯誤回報：無 auth、專屬限流、payload allowlist + 截斷、
 * 寫入 logger warn CLIENT_ERROR 分類。
 */
import cookieParser from "cookie-parser";
import express from "express";
import request from "supertest";

import { logger } from "../../utils/logger";
import clientErrorRoutes from "../client-error.routes";

// 比照 app.ts 掛載：cookieParser 之後、全域 limiter/parser 之前，
// router 自帶 limiter 與 16kb JSON parser。
const app = express();
app.use(cookieParser());
app.use("/api/client-error", clientErrorRoutes);

describe("POST /api/client-error (VV ERR-1)", () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    warnSpy = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("accepts a valid report with 204 and logs it under CLIENT_ERROR", async () => {
    const res = await request(app).post("/api/client-error").send({
      boundary: "locale",
      message: "Cannot read properties of undefined",
      stack: "Error: boom\n at Page (page.tsx:1:1)",
      digest: "digest-123",
      path: "/dashboard/viewer/12345678",
      locale: "zh-TW",
    });

    expect(res.status).toBe(204);
    expect(warnSpy).toHaveBeenCalledWith(
      "CLIENT_ERROR",
      "Frontend render error reported",
      expect.objectContaining({
        boundary: "locale",
        message: "Cannot read properties of undefined",
        digest: "digest-123",
        // path 的數字識別段正規化，不把 viewer/channel id 寫進 log
        path: "/dashboard/viewer/:id",
        locale: "zh-TW",
      })
    );
  });

  it("rejects wrong field types with 400 and does not log", async () => {
    const res = await request(app)
      .post("/api/client-error")
      .send({ boundary: "locale", message: 42 });

    expect(res.status).toBe(400);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("rejects an unknown boundary with 400", async () => {
    const res = await request(app)
      .post("/api/client-error")
      .send({ boundary: "somewhere", message: "boom" });

    expect(res.status).toBe(400);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("rejects non-JSON bodies with 415", async () => {
    const res = await request(app)
      .post("/api/client-error")
      .set("Content-Type", "text/plain")
      .send("boundary=locale&message=boom");

    expect(res.status).toBe(415);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("rejects payloads over 16kb with 413", async () => {
    const res = await request(app)
      .post("/api/client-error")
      .send({ boundary: "global", message: "x".repeat(20 * 1024) });

    expect(res.status).toBe(413);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("truncates long fields and strips unknown fields before logging", async () => {
    const res = await request(app)
      .post("/api/client-error")
      .send({
        boundary: "global",
        message: "m".repeat(600),
        stack: "s".repeat(3000),
        digest: "d".repeat(200),
        path: `/${"p".repeat(600)}`,
        locale: "l".repeat(32),
        injected: "should-not-be-logged",
      });

    expect(res.status).toBe(204);
    const logged = warnSpy.mock.calls[0][2] as Record<string, unknown>;
    expect((logged.message as string).length).toBe(500);
    expect((logged.stack as string).length).toBe(2000);
    expect((logged.digest as string).length).toBe(128);
    expect((logged.path as string).length).toBeLessThanOrEqual(512);
    expect((logged.locale as string).length).toBe(16);
    expect(logged).not.toHaveProperty("injected");
  });

  // 放最後：與前面測試共用同一 IP 的 per-key 額度（20 次/分），
  // 連打到 429 為止，證明專屬 limiter 有生效。
  it("rate limits repeated reports with 429", async () => {
    let status = 0;
    let body: { error?: string; code?: string } = {};
    for (let i = 0; i < 25 && status !== 429; i += 1) {
      const res = await request(app)
        .post("/api/client-error")
        .send({ boundary: "locale", message: `spam ${i}` });
      status = res.status;
      body = res.body;
    }
    expect(status).toBe(429);
    // WX：限流 body 統一帶 RATE_LIMITED code
    expect(body.code).toBe("RATE_LIMITED");
  });
});
