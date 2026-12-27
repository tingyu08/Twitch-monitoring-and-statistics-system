/**
 * 登入逾時預算守衛：後端 OAuth 總預算 + 舊 token 存活探測上限
 * + token 交易最壞約 21 秒
 * 必須小於前端交換逾時預設，否則慢登入會被前端提早 abort、
 * 後端照跑完也回不了友善錯誤。定案值與平台設定清單見
 * docs/technical/pending-decisions.md。21 秒是文件化的交易上界
 * （非程式常數），只鎖程式裡真有的三個值與此關係。
 */
import { readFileSync } from "fs";
import { join } from "path";

function parseConstant(source: string, name: string): number {
  const match = source.match(new RegExp(`${name} = ([0-9_]+)`));
  if (!match) throw new Error(`找不到常數 ${name}`);
  return Number(match[1]!.replace(/_/g, ""));
}

describe("login timeout budget", () => {
  it("backend OAuth deadline + token transaction worst case stays under frontend timeout", () => {
    const authService = readFileSync(join(__dirname, "../auth.service.ts"), "utf8");
    const callbackRoute = readFileSync(
      join(__dirname, "../../../../../frontend/src/app/auth/twitch/callback/route.ts"),
      "utf8"
    );
    const oauthDeadlineMs = parseConstant(authService, "LOGIN_OAUTH_DEADLINE_MS");
    const probeBudgetMs = parseConstant(authService, "LOGIN_TOKEN_PROBE_BUDGET_MS");
    const frontendTimeoutMs = parseConstant(callbackRoute, "DEFAULT_EXCHANGE_TIMEOUT_MS");
    expect(oauthDeadlineMs).toBe(35_000);
    expect(probeBudgetMs).toBe(10_000);
    expect(frontendTimeoutMs).toBe(75_000);
    expect(oauthDeadlineMs + probeBudgetMs + 21_000).toBeLessThan(frontendTimeoutMs);
  });
});
