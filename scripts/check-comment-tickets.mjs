#!/usr/bin/env node
/**
 * 註解票號守衛：審查票號與階段代號寫在 commit/PR，不寫進註解。
 * 註解只說明現行行為與理由（必須如何、否則會怎樣），不寫沿革。
 *
 * 掃描範圍：backend/frontend/extension/scripts/tools/.github/deploy
 * 與根目錄設定檔的「行首註解」（//、#、區塊註解的 * 行）。
 * 排除：已套用的 migration.sql（改了 checksum 不符）、
 * deploy_entry.sh（改註解會改 sha256、部署 log 誤報舊版，
 * 需人工重裝才生效）、產生的 openapi-types.ts。
 * openapi.yaml 是合約文件，整檔掃描（description 也不得帶票號）。
 *
 * 禁止型態（全形冒號標籤一律視為階段代號，正當縮寫請改寫句式）：
 * - 第 N 輪審查 / 第 N 輪辯論
 * - 評分票號與審查分支代號
 * - SEC-n / TYP-n / DOC-n / ERR-n / ARC-n / PERF-n / TEST-n / QUAL-n
 * - 註解開頭的 <代號>：標籤
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PATTERNS = [
  /第 ?\d ?輪(?:審查|辯論)/,
  /rescore|review-r6/,
  /\b(?:SEC|TYP|DOC|ERR|ARC|PERF|TEST|QUAL)-\d+/,
  /^\s*(?:\/\/|#|\*)\s*[A-Z]{2,3}(?:（[^）]*）)?[:：]/,
];

const EXCLUDED = /migration\.sql$|deploy_entry\.sh$|openapi-types\.ts$|package-lock\.json$/;
const SCANNED_EXT = /\.(ts|tsx|js|mjs|cjs|yml|yaml|sh|prisma|css)$/;

const files = execFileSync("git", ["ls-files"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean)
  .filter((f) => !EXCLUDED.test(f))
  .filter(
    (f) =>
      SCANNED_EXT.test(f) ||
      f === "Dockerfile" ||
      f === ".dockerignore" ||
      f.endsWith(".env.example")
  );

const violations = [];
for (const file of files) {
  const isOpenApi = file.endsWith("openapi.yaml");
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, index) => {
    const trimmed = line.trimStart();
    const isComment =
      trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*");
    if (!isComment && !isOpenApi) return;
    if (PATTERNS.some((pattern) => pattern.test(line))) {
      violations.push(`${file}:${index + 1}: ${trimmed.slice(0, 100)}`);
    }
  });
}

if (violations.length > 0) {
  console.error("註解含審查票號/階段代號，請改寫為現行行為與理由（票號寫 commit/PR）：");
  for (const violation of violations) console.error(`  ${violation}`);
  process.exit(1);
}
console.log(`comment ticket check ok (${files.length} files)`);
