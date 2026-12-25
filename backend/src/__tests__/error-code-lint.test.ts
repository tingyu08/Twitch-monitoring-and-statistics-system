/**
 * 第 6 輪審查 WX（ERR-3）：eslint.config.mjs 的 no-restricted-syntax 規則禁止
 * JSON 錯誤回應 { error } 不帶 code、限流 message 不帶 code（統一格式見
 * utils/error-response.ts）。CI 的 `npm run lint` 靠這條規則擋回歸；
 * 這裡確認 selector 真的會觸發、也不誤擋合法寫法（比照 log-pii-lint）。
 */
import { spawnSync } from "child_process";
import path from "path";

const BACKEND_ROOT = path.resolve(__dirname, "../..");
const ESLINT_BIN = path.join(BACKEND_ROOT, "node_modules", ".bin", "eslint");

type LintMessage = { ruleId: string | null; message: string };

function lintSource(source: string): LintMessage[] {
  const result = spawnSync(
    ESLINT_BIN,
    ["--stdin", "--stdin-filename", "src/__wx_probe__.ts", "--format", "json"],
    { cwd: BACKEND_ROOT, input: source, encoding: "utf8" }
  );
  const parsed = JSON.parse(result.stdout) as Array<{ messages: LintMessage[] }>;
  return parsed[0].messages.filter((m) => m.ruleId === "no-restricted-syntax");
}

describe("error code lint rule (WX)", () => {
  jest.setTimeout(30000);

  it.each([
    ["plain { error }", 'res.status(401).json({ error: "Unauthorized" });'],
    ["success envelope without code", 'res.status(500).json({ success: false, error: "x" });'],
    ["health shape without code", 'res.status(503).json({ status: "unhealthy", error: "x" });'],
    ["rate limit message without code", 'rateLimit({ message: { error: "Too many" } });'],
  ])("flags %s", (_name, call) => {
    const source = `declare const res: any, rateLimit: any;\n${call}\n`;
    const messages = lintSource(source);
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0].message).toContain("WX");
  });

  it.each([
    ["{ error, code }", 'res.status(401).json({ error: "Unauthorized", code: "UNAUTHORIZED" });'],
    [
      "envelope with code",
      'res.status(500).json({ success: false, error: "x", code: "INTERNAL_ERROR" });',
    ],
    ["sendError", 'sendError(res, 401, "UNAUTHORIZED", "Unauthorized");'],
    ["rateLimitBody", 'rateLimit({ message: rateLimitBody("Too many") });'],
    ["success payload", "res.json({ success: true });"],
    ["nested error field is not a response body", "res.json({ data: { error: null } });"],
  ])("allows %s", (_name, call) => {
    const source = `declare const res: any, rateLimit: any;\ndeclare function sendError(...a: any[]): any;\ndeclare function rateLimitBody(m: string): any;\n${call}\n`;
    expect(lintSource(source)).toHaveLength(0);
  });
});
