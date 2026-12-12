/**
 * 第 6 輪審查 DP：eslint.config.mjs 的 no-restricted-syntax 規則禁止 info/warn/error
 * log 帶 viewerId / userId / twitchUserId 明文（GDPR：production log 刪帳清不到）。
 * CI 的 `npm run lint` 靠這條規則擋回歸；這裡確認 selector 真的會觸發、也不誤擋合法寫法。
 */
import { spawnSync } from "child_process";
import path from "path";

const BACKEND_ROOT = path.resolve(__dirname, "../..");
const ESLINT_BIN = path.join(BACKEND_ROOT, "node_modules", ".bin", "eslint");

type LintMessage = { ruleId: string | null; message: string };

function lintSource(source: string): LintMessage[] {
  const result = spawnSync(
    ESLINT_BIN,
    ["--stdin", "--stdin-filename", "src/__dp_probe__.ts", "--format", "json"],
    { cwd: BACKEND_ROOT, input: source, encoding: "utf8" }
  );
  const parsed = JSON.parse(result.stdout) as Array<{ messages: LintMessage[] }>;
  return parsed[0].messages.filter((m) => m.ruleId === "no-restricted-syntax");
}

describe("log PII lint rule (DP)", () => {
  jest.setTimeout(30000);

  it.each([
    ["template viewerId", 'logger.info("A", `x ${viewerId}`);'],
    ["object shorthand", 'logger.warn("A", "x", { viewerId });'],
    ["member twitchUserId", 'logger.error("A", `x ${user.twitchUserId}`, err);'],
    ["category logger", "authLogger.info(`x ${userId}`);"],
  ])("flags %s", (_name, call) => {
    const source = `declare const logger: any, authLogger: any, viewerId: string, userId: string,
      user: { twitchUserId: string }, err: unknown;\n${call}\n`;
    const messages = lintSource(source);
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0].message).toContain("DP");
  });

  it.each([
    ["hashed id", 'logger.error("A", `x ${hashLogId(viewerId)}`);'],
    ["debug level", 'logger.debug("A", `x ${viewerId}`);'],
    ["event only", 'logger.info("A", "done");'],
  ])("allows %s", (_name, call) => {
    const source = `declare const logger: any, viewerId: string;
      declare function hashLogId(id: string): string;\n${call}\n`;
    expect(lintSource(source)).toHaveLength(0);
  });
});
