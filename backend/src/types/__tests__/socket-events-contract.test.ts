/**
 * ADS（rescore-2 #79）：Socket.IO 契約在 backend/frontend 各一份鏡像，
 * 全文必須逐字相同。兩邊 typecheck 各看各的，鏡像漂移（例如前端把
 * startedAt 改回必填 string）不會讓任一邊變紅，靠本測試鎖定；
 * 跨套件讀檔比照 env-example-coverage.test.ts 先例。
 */
import fs from "fs";
import path from "path";

const BACKEND_CONTRACT = path.resolve(__dirname, "../socket-events.ts");
const FRONTEND_CONTRACT = path.resolve(__dirname, "../../../../frontend/src/lib/socket-events.ts");

describe("socket-events 契約鏡像", () => {
  it("backend 與 frontend 兩份契約檔逐字相同", () => {
    const backend = fs.readFileSync(BACKEND_CONTRACT, "utf8");
    const frontend = fs.readFileSync(FRONTEND_CONTRACT, "utf8");
    expect(frontend).toBe(backend);
  });

  it("startedAt 在 wire 上是 string | null，不得宣告為必填 string", () => {
    const backend = fs.readFileSync(BACKEND_CONTRACT, "utf8");
    expect(backend).toContain("startedAt: string | null;");
    expect(backend).not.toMatch(/startedAt: string;/);
  });
});
