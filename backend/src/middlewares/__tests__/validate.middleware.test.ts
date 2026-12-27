import express from "express";
import type { Request, Response } from "express";
import request from "supertest";
import { z } from "zod";

import { fake, mockRes } from "../../../test-helpers/private-access";
import { logger } from "../../utils/logger";
import { validateRequest } from "../validate.middleware";

jest.mock("../../utils/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const makeRes = () => mockRes();

describe("validateRequest", () => {
  it("should call next() when no schema provided", async () => {
    const req = fake<Request>({ body: {}, query: {}, params: {} });
    const res = makeRes();
    const next = jest.fn();
    await validateRequest({})(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it("should validate body and call next on success", async () => {
    const schema = { body: z.object({ name: z.string() }) };
    const req = fake<Request>({ body: { name: "Alice" }, query: {}, params: {} });
    const res = makeRes();
    const next = jest.fn();
    await validateRequest(schema)(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(req.body).toEqual({ name: "Alice" });
  });

  it("should return 400 on body ZodError", async () => {
    const schema = { body: z.object({ age: z.number() }) };
    const req = fake<Request>({ body: { age: "not-a-number" }, query: {}, params: {} });
    const res = makeRes();
    const next = jest.fn();
    await validateRequest(schema)(req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: "Validation Error",
        code: "VALIDATION_ERROR",
        details: expect.any(Array),
      })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("should validate query and call next on success", async () => {
    const schema = { query: z.object({ page: z.string() }) };
    const req = fake<Request>({ body: {}, query: { page: "1" }, params: {} });
    const res = makeRes();
    const next = jest.fn();
    await validateRequest(schema)(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it("should return 400 on query ZodError", async () => {
    const schema = { query: z.object({ limit: z.number() }) };
    const req = fake<Request>({ body: {}, query: { limit: "bad" }, params: {} });
    const res = makeRes();
    const next = jest.fn();
    await validateRequest(schema)(req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(next).not.toHaveBeenCalled();
  });

  it("should validate params and call next on success", async () => {
    const schema = { params: z.object({ id: z.string() }) };
    const req = fake<Request>({ body: {}, query: {}, params: { id: "abc" } });
    const res = makeRes();
    const next = jest.fn();
    await validateRequest(schema)(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it("should return 400 on params ZodError", async () => {
    const schema = { params: z.object({ id: z.number() }) };
    const req = fake<Request>({ body: {}, query: {}, params: { id: "not-number" } });
    const res = makeRes();
    const next = jest.fn();
    await validateRequest(schema)(req, res, next);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(next).not.toHaveBeenCalled();
  });

  it("should validate body + query + params together", async () => {
    const schema = {
      body: z.object({ name: z.string() }),
      query: z.object({ page: z.string() }),
      params: z.object({ id: z.string() }),
    };
    const req = fake<Request>({
      body: { name: "Bob" },
      query: { page: "2" },
      params: { id: "xyz" },
    });
    const res = makeRes();
    const next = jest.fn();
    await validateRequest(schema)(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it("should include path and message in ZodError details", async () => {
    const schema = { body: z.object({ email: z.string().email() }) };
    const req = fake<Request>({ body: { email: "not-email" }, query: {}, params: {} });
    const res = makeRes();
    const next = jest.fn();
    await validateRequest(schema)(req, res, next);
    const jsonArg = res.json.mock.calls[0]![0] as {
      details: Array<{ path: unknown; message: unknown }>;
    };
    expect(jsonArg.details[0]).toHaveProperty("path");
    expect(jsonArg.details[0]).toHaveProperty("message");
  });

  it("should return 500 on non-ZodError", async () => {
    const schema = {
      body: {
        parseAsync: jest.fn().mockRejectedValue(new Error("Unexpected error")),
      } as unknown as z.ZodTypeAny,
    };
    const req = fake<Request>({ body: {}, query: {}, params: {} });
    const res = makeRes();
    const next = jest.fn();
    await validateRequest(schema)(req, res, next);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: "Internal Server Error",
      code: "INTERNAL_ERROR",
    });
    expect(next).not.toHaveBeenCalled();
    // 非 ZodError 不再靜默，記錄原始錯誤。
    expect(logger.error).toHaveBeenCalledWith(
      "Validation",
      expect.any(String),
      expect.objectContaining({ message: "Unexpected error" })
    );
  });
});

// Express 5 的 req.query 只有 getter，直接賦值必定 500。
// 用真的 express app + supertest 驗證 query schema 可用、且轉換後的值
// 會出現在 req.query 給後續 handler。
describe("validateRequest with a real Express 5 app", () => {
  const buildApp = () => {
    const app = express();
    app.get(
      "/items",
      validateRequest({
        query: z.object({
          page: z.coerce.number().int().min(1),
          tag: z.string().optional(),
        }),
      }),
      (req: Request, res: Response) => {
        res.json({ query: req.query, pageType: typeof req.query.page });
      }
    );
    return app;
  };

  beforeEach(() => {
    (logger.error as jest.Mock).mockClear();
  });

  it("exposes the parsed query on req.query instead of returning 500", async () => {
    const res = await request(buildApp()).get("/items?page=2&tag=x");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ query: { page: 2, tag: "x" }, pageType: "number" });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("returns 400 for an invalid query", async () => {
    const res = await request(buildApp()).get("/items?page=0");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Validation Error");
    expect(res.body.details[0].path).toBe("page");
  });

  it("strips unknown query keys per the schema", async () => {
    const res = await request(buildApp()).get("/items?page=1&extra=1");
    expect(res.status).toBe(200);
    expect(res.body.query).toEqual({ page: 1 });
  });
});

// 非 JSON body 不會被 express.json 解析，以前會被當空
// body 放行 strict 空物件 schema（opt-all 誤用繞過）。有 body 內容但
// Content-Type 非 JSON 回 415；無 body 或 JSON 空物件照常通過。
describe("validateRequest non-JSON body (VF)", () => {
  const buildApp = () => {
    const app = express();
    app.use(express.json());
    app.post(
      "/opt-all",
      validateRequest({ body: z.strictObject({}) }),
      (_req: Request, res: Response) => {
        res.json({ ok: true });
      }
    );
    return app;
  };

  it("returns 415 for a urlencoded body instead of treating it as empty", async () => {
    const res = await request(buildApp())
      .post("/opt-all")
      .set("Content-Type", "application/x-www-form-urlencoded")
      .send("enabled=false");
    expect(res.status).toBe(415);
  });

  it("returns 415 for a text body carrying JSON text", async () => {
    const res = await request(buildApp())
      .post("/opt-all")
      .set("Content-Type", "text/plain")
      .send('{"enabled":false}');
    expect(res.status).toBe(415);
  });

  it("still accepts no body and an empty JSON object", async () => {
    expect((await request(buildApp()).post("/opt-all")).status).toBe(200);
    expect((await request(buildApp()).post("/opt-all").send({})).status).toBe(200);
  });

  it("still returns 400 for a JSON body with fields", async () => {
    const res = await request(buildApp()).post("/opt-all").send({ enabled: false });
    expect(res.status).toBe(400);
  });

  // express.json 預設不解析 +json，舊版 validate 放行
  // endsWith("+json") 讓 body 被當空物件、strict schema 誤放行。有 body
  // 卻未被解析一律 415，不分 top-level 與 subtype 寫法。
  it.each([
    "application/vnd.api+json",
    "application/ld+json",
    "text/foo+json",
    "application/(x)+json",
  ])("returns 415 for unparsed %s body instead of treating it as empty", async (contentType) => {
    const res = await request(buildApp())
      .post("/opt-all")
      .set("Content-Type", contentType)
      .send('{"enabled":false}');
    expect(res.status).toBe(415);
    expect(res.body.code).toBe("UNSUPPORTED_MEDIA_TYPE");
  });

  it("returns 415 for a malformed +json body (never parsed, never 400)", async () => {
    const res = await request(buildApp())
      .post("/opt-all")
      .set("Content-Type", "application/vnd.api+json")
      .send("{bad");
    expect(res.status).toBe(415);
  });

  // chunked 空 body：parser 給 {}（實測），不得誤擋無 body 的 POST；
  // chunked 帶 +json 內容則未解析、回 415。用真 http 送 chunked。
  it("accepts chunked empty JSON body but rejects chunked +json body", async () => {
    const http = await import("http");
    const server = buildApp().listen(0);
    const { port } = server.address() as { port: number };
    const raw = (headers: Record<string, string>, chunks: string[]) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request({ port, path: "/opt-all", method: "POST", headers }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
        chunks.forEach((chunk) => req.write(chunk));
        req.end();
      });
    try {
      await expect(
        raw({ "Transfer-Encoding": "chunked", "Content-Type": "application/json" }, [])
      ).resolves.toBe(200);
      await expect(
        raw({ "Transfer-Encoding": "chunked", "Content-Type": "application/vnd.api+json" }, [
          '{"enabled":false}',
        ])
      ).resolves.toBe(415);
    } finally {
      server.close();
    }
  });
});

// strict 空 query 對 Express 預設 query parser 各種
// 寫法的實際行為（?enabled 無等號、?a[b]=1 字面鍵、重複參數陣列、
// 只有 ? 為空物件放行），用真 express 鎖定，不靠推測。
describe("validateRequest strict empty query parsing (ZG)", () => {
  const buildApp = () => {
    const app = express();
    app.post(
      "/opt-all",
      validateRequest({ query: z.strictObject({}), body: z.strictObject({}) }),
      (_req: Request, res: Response) => {
        res.json({ ok: true });
      }
    );
    return app;
  };

  it.each(["?enabled=false", "?enabled", "?a[b]=1", "?a=1&a=2"])(
    "returns 400 VALIDATION_ERROR for %s",
    async (query) => {
      const res = await request(buildApp()).post(`/opt-all${query}`);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
    }
  );

  it("accepts a bare ? and no query string", async () => {
    expect((await request(buildApp()).post("/opt-all?")).status).toBe(200);
    expect((await request(buildApp()).post("/opt-all")).status).toBe(200);
  });
});
