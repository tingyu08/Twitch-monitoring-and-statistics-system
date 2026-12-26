/**
 * eslint selector 探針共用 helper（log-pii/error-code 共用）。
 *
 * 以 --stdin 把探針原始碼餵給真 eslint.config.mjs，確認 no-restricted-syntax
 * selector 真的會觸發、也不誤擋合法寫法。
 *
 * ZA 修復 XJ type-aware 整合後探針全滅：探針是虛擬檔名（src/__*_probe__.ts），
 * 不在 tsconfig.test.json 的 TS program 內，type-aware parser 直接報
 * ruleId=null 的 fatal 錯誤，selector 從未被驗證（flags 全紅、allows 空過），
 * 且每案 spawn eslint 重建 program 耗時數百秒。故 CLI 只覆寫 type-aware
 * 部分（project:false + 關閉 floating/misused/no-unsafe-* 規則），其餘區塊（含
 * no-restricted-syntax 本體）仍全套用：日後有人在 type-aware 區塊加同名
 * 規則整條取代個資/錯誤碼 selector，探針仍抓得到。
 * 任何 ruleId=null（parser 錯誤、File ignored 警告等）或 spawn 異常直接
 * throw，不再讓探針空過。
 */
import { spawnSync } from "child_process";
import path from "path";

const BACKEND_ROOT = path.resolve(__dirname, "..");
const ESLINT_BIN = path.join(BACKEND_ROOT, "node_modules", ".bin", "eslint");

export type LintProbeMessage = { ruleId: string | null; message: string };

export function lintProbe(probeFilename: string, source: string): LintProbeMessage[] {
  const result = spawnSync(
    ESLINT_BIN,
    [
      "--stdin",
      "--stdin-filename",
      probeFilename,
      "--format",
      "json",
      "--parser-options",
      "project:false",
      "--rule",
      "@typescript-eslint/no-floating-promises: off",
      "--rule",
      "@typescript-eslint/no-misused-promises: off",
      // no-unsafe-* 同為 type-aware，探針虛擬檔不在 program
      // 內，一併關閉（同 floating/misused 理由）。
      "--rule",
      "@typescript-eslint/no-unsafe-assignment: off",
      "--rule",
      "@typescript-eslint/no-unsafe-member-access: off",
      "--rule",
      "@typescript-eslint/no-unsafe-call: off",
      "--rule",
      "@typescript-eslint/no-unsafe-return: off",
      "--rule",
      "@typescript-eslint/no-unsafe-argument: off",
    ],
    { cwd: BACKEND_ROOT, input: source, encoding: "utf8" }
  );
  if (result.error || result.signal || (result.status !== 0 && result.status !== 1)) {
    throw new Error(
      `eslint 探針 spawn 異常：status=${result.status} signal=${result.signal} ` +
        `error=${result.error?.message ?? "none"} stderr=${result.stderr?.slice(0, 500) ?? ""}`
    );
  }
  const parsed = JSON.parse(result.stdout) as Array<{ messages: LintProbeMessage[] }>;
  const messages = parsed[0]?.messages ?? [];
  const fatal = messages.filter((m) => m.ruleId === null);
  if (fatal.length > 0) {
    throw new Error(
      `eslint 探針出現 ruleId=null 訊息（parser 錯誤或檔案被忽略，selector 未驗證）：` +
        fatal.map((m) => m.message).join(" | ")
    );
  }
  return messages.filter((m) => m.ruleId === "no-restricted-syntax");
}
