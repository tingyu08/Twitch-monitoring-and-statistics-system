/**
 * 第 6 輪審查 YJ：401 全掃真回應驗證。openapi.yaml 73 個 401 全
 * $ref 共用 Unauthorized 元件（Error 形狀），靜態稽核只證明文件
 * 有寫，本檔對真 app 不帶憑證逐操作打，證明實際回應確為 401
 * Error（admin/monitoring/health detailed/eventsub 的 401 在
 * requireAdmin 之前、refresh/socket-token/extension auth-token
 * 手寫 sendError，形狀同為 Error）。
 *
 * 注意：apiLimiter 每 IP 100 次/15 分，全掃吃掉約 67 次，只掃一輪
 * （再加壞 token 輪會變 429）；ENABLE_MONITORING 在 App 建構時讀，
 * 須先設 env 再 require app；Redis 三變數清空避免本機 .env 建
 * BullMQ 連線；路徑參數用合法 UUID，router.param 先於 requireAuth
 * 時非法值會先回 400。
 */
import request from "supertest";

import { listErrorResponses } from "../../test-helpers/openapi-error-audit";
import { expectResponseMatchesSchema, loadOpenApi } from "../../test-helpers/openapi-schema";

process.env.REDIS_URL = "";
process.env.REDIS_URI = "";
process.env.REDIS_CONNECTION_STRING = "";
process.env.ENABLE_MONITORING = "true";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const app = (require("../app") as typeof import("../app")).default;

const doc = loadOpenApi();
const UUID = "00000000-0000-4000-8000-000000000000";

describe("全部文件化 401 操作不帶憑證回 401 Error（YJ 全掃）", () => {
  it("73 個操作逐一驗證 status、code 與 schema", async () => {
    const unauthorized = listErrorResponses(doc).filter((e) => e.status === "401");
    expect(unauthorized.length).toBeGreaterThanOrEqual(73);
    for (const { method, pathName } of unauthorized) {
      const url = pathName.replace(/\{[^}]+\}/g, UUID);
      const res = await request(app)[method as "get"](url);
      expect({ method, pathName, status: res.status }).toEqual({
        method,
        pathName,
        status: 401,
      });
      const expectedCode =
        pathName === "/api/auth/refresh" ? "AUTH_REFRESH_TOKEN_MISSING" : "UNAUTHORIZED";
      expect(res.body.code).toBe(expectedCode);
      expectResponseMatchesSchema(doc, method, pathName, 401, res.body);
    }
  }, 60000);
});
