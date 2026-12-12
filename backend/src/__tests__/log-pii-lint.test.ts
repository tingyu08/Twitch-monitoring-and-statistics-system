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
    // 第 6 輪審查 DT：顯示名稱也不得進 info/warn/error log
    ["member displayName", 'logger.warn("A", `x ${streamer.displayName}`);'],
    ["userName", 'logger.error("A", `x ${userName}`, err);'],
    ["username shorthand", 'logger.info("A", "x", { username });'],
    // 第 6 輪審查 DU：索引存取
    ["indexed viewerIds[i]", 'logger.warn("A", `x ${viewerIds[i]}`, err);'],
    ["string-indexed row['viewerId']", 'logger.warn("A", `x ${row["viewerId"]}`, err);'],
    // 第 6 輪審查 ES：*DisplayName 字尾（Twurple event 欄位）
    ["member broadcasterDisplayName", 'logger.info("A", `x ${event.broadcasterDisplayName}`);'],
    ["userDisplayName shorthand", 'logger.warn("A", "x", { userDisplayName });'],
    ["string-indexed DisplayName", 'logger.info("A", `x ${row["broadcasterDisplayName"]}`);'],
  ])("flags %s", (_name, call) => {
    const source = `declare const logger: any, authLogger: any, viewerId: string, userId: string,
      user: { twitchUserId: string }, err: unknown, streamer: { displayName: string },
      userName: string, username: string, viewerIds: string[], i: number,
      row: Record<string, string>, event: { broadcasterDisplayName: string },
      userDisplayName: string;\n${call}\n`;
    const messages = lintSource(source);
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0].message).toContain("DP");
  });

  it.each([
    ["hashed id", 'logger.error("A", `x ${hashLogId(viewerId)}`);'],
    ["debug level", 'logger.debug("A", `x ${viewerId}`);'],
    ["debug displayName", 'logger.debug("A", `x ${streamer.displayName}`);'],
    ["event only", 'logger.info("A", "done");'],
    // 第 6 輪審查 DU：啟動快取預熱的寫法
    ["hashed indexed batch[index]", 'logger.warn("A", `x ${hashLogId(batch[index])}`);'],
    ["hashed string-indexed", 'logger.warn("A", `x ${hashLogId(row["viewerId"])}`);'],
    // 第 6 輪審查 ES
    ["hashed broadcasterId", 'logger.info("A", `x ${hashLogId(event.broadcasterId)}`);'],
    ["debug broadcasterDisplayName", 'logger.debug("A", `x ${event.broadcasterDisplayName}`);'],
  ])("allows %s", (_name, call) => {
    const source = `declare const logger: any, viewerId: string, streamer: { displayName: string },
      batch: string[], index: number, row: Record<string, string>,
      event: { broadcasterId: string; broadcasterDisplayName: string };
      declare function hashLogId(id: string): string;\n${call}\n`;
    expect(lintSource(source)).toHaveLength(0);
  });
});
