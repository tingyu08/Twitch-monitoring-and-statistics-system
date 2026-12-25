/**
 * 第 6 輪審查 ZP（DOC-4）：86 操作 500 全掃真回應驗證。
 *
 * 做法：mock cookie-parser 使其 middleware 同步拋錯——它掛在全部
 * 路由與限流之前（app.ts），每個操作都會經全域 error handler 回
 * 500 Error 形狀，且不消耗限流額度（與 401 全掃、非 401 真回應
 * 分檔的理由相同）。逐操作斷言 status/code 並以文件化 500 schema
 * 驗證（含 AdminInternalError/health-detailed anyOf 的 Error 分支、
 * revenue export 的 RevenueExportErrorResponse 分支）。
 * handler 專屬形狀（admin envelope 等）由
 * openapi-internal-error-real-app.test.ts 逐形狀觸發。
 */
import request from "supertest";

import { expectResponseMatchesSchema, loadOpenApi } from "../../test-helpers/openapi-schema";

jest.mock("cookie-parser", () => () => () => {
  throw new Error("ZP scan: forced global middleware failure");
});

process.env.REDIS_URL = "";
process.env.REDIS_URI = "";
process.env.REDIS_CONNECTION_STRING = "";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const app = (require("../app") as typeof import("../app")).default;

const doc = loadOpenApi();
const METHODS = ["get", "post", "put", "patch", "delete"] as const;

const operations: Array<{ method: (typeof METHODS)[number]; pathName: string }> = [];
for (const [pathName, ops] of Object.entries(doc.paths)) {
  for (const method of METHODS) {
    if (ops[method]) operations.push({ method, pathName });
  }
}

describe("全部操作全域層 500 符合 openapi schema（ZP）", () => {
  it("文件化操作數不少於 86（全掃不假綠）", () => {
    expect(operations.length).toBeGreaterThanOrEqual(86);
  });

  it.each(operations.map((op) => [`${op.method.toUpperCase()} ${op.pathName}`, op] as const))(
    "%s 回 500 INTERNAL_ERROR 且符合文件化 schema",
    async (_label, op) => {
      const url = op.pathName.replace(/\{(\w+)\}/g, "00000000-0000-4000-8000-000000000001");
      const res = await request(app)[op.method](url);
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: "Internal Server Error", code: "INTERNAL_ERROR" });
      expectResponseMatchesSchema(doc, op.method, op.pathName, 500, res.body);
    }
  );
});
