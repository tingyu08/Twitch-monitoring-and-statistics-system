#!/usr/bin/env node
/**
 * 註解票號守衛：審查票號與階段代號寫在 commit/PR，不寫進註解。
 * 註解只說明現行行為與理由（必須如何、否則會怎樣），不寫沿革。
 *
 * 掃描範圍：backend/frontend/extension/scripts/tools/.github/deploy
 * 與根目錄設定檔。明確票號型態（第 N 輪審查、review-rN、rescore、
 * Round N review、SEC-n 類）掃全文，含字串與測試名稱；裸代號只掃
 * 註解段（行首 //、#、區塊 *、JSX、SQL --、行尾註解）。
 * 排除：已套用的 migration.sql（改了 checksum 不符）、
 * 產生的 openapi-types.ts。deploy_entry.sh 納入檢查（改註解
 * 會改 sha256，需人工重裝才與 repo 版一致，見 deploy README
 * 的版本比對段）。
 * openapi.yaml 是合約文件，整檔掃描（description 也不得帶票號）。
 *
 * 裸代號規則：階段代號已用盡幾乎所有兩字母組合與 A 開頭三字母，
 * 因此兩字母大寫 token 一律禁止、正當縮寫逐個列入 allowlist；
 * A 開頭三字母同理。新增正當縮寫時加進 allowlist 並確認它沒有
 * 被當票號用過。字母+數字子代號（H2、M6 類）同樣禁止，
 * 快取層級等正當用法列 allowlist。
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// 明確票號型態：全文掃描（含字串、測試名稱、JSON/SQL 內容）。
const EXPLICIT_PATTERNS = [
  /第 ?\d ?輪(?:審查|辯論|代號)/,
  /第 ?\d ?輪(?=[：加已])/,
  /review-r\d/,
  /rescore/,
  /Round \d+ review/i,
  /\b(?:SEC|TYP|DOC|ERR|ARC|PERF|TEST|QUAL|QUA|MEM)-\d+\b/,
];

// 兩字母正當縮寫（其餘兩字母大寫 token 視為階段代號）。
const ALLOW_TWO_LETTER = new Set([
  "DB",
  "CI",
  "GA",
  "ID",
  "IP",
  "IO",
  "JS",
  "TS",
  "UI",
  "TZ",
  "TW",
  "MM",
  "DD",
  "OK",
  "OR",
  "IN",
  "PR",
  "OS",
  "VM",
  "FK",
  "PG",
  "GC",
  "MB",
  "AA",
  "IS",
  "CR",
  "LF",
  "ON",
  "AT",
]);

// A 開頭三字母正當縮寫（其餘 A 開頭三字母視為階段代號）。
const ALLOW_A_THREE = new Set([
  "API",
  "ALS",
  "ADD",
  "AST",
  "ASC",
  "AND",
  "ALL",
  "ANY",
  "AVG",
  "AES",
  "APP",
  "AWS",
]);

// 字母+數字正當用法：快取層級、JS 引擎、控制字元、重新整理鍵。
const ALLOW_LETTER_DIGIT = new Set(["L1", "L2", "V8", "C0", "C1", "F5"]);

// CODE-數字正當技術名詞。
const ALLOW_CODE_DASH = new Set([
  "UTF-16",
  "UTF-8",
  "SHA-256",
  "SHA-1",
  "AES-256",
  "UTC-5",
  "UTC-3",
  "ISO-8601",
]);

// SQL 片語先剝除，避免 DO/IS/BY/ON 等關鍵字被當裸代號。
const SQL_PHRASES =
  /\b(?:DO UPDATE|DO NOTHING|IS NOT NULL|IS NOT|IS NULL|ORDER BY|GROUP BY|ON CONFLICT|FOR NO KEY UPDATE|FOR SHARE|FOR UPDATE|LEFT JOIN|INNER JOIN|FULL OUTER JOIN)\b/g;

const RESIDUE_PATTERNS = [
  /（）/, // 空全形括號
  /（[：；]/, // 括號內只剩標點
  /、：/, // 頓號後直接冒號
  /[：；][：；]/, // 連續標點
  /（\d+）：/, // （4）：式殘留標籤
  /（\d[：；]/, // （2：式殘留標籤
  /（\d）。/, // （5）。式殘留標籤
  /\bL[12]：/, // L1：/L2：式殘留標籤（快取層級寫法不帶全形冒號）
  /[（(]:\d+/, // （:633 式行號引用
  /\b[\w.-]+\.(?:ts|tsx|js|mjs|cjs):\d+\b/, // 檔名.ts:123 行號引用
];

const EXCLUDED = /migration\.sql$|openapi-types\.ts$|package-lock\.json$/;
const SCANNED_EXT = /\.(ts|tsx|js|mjs|cjs|yml|yaml|sh|prisma|css|sql|json)$/;

/** 取出一行的註解段（可能多段）；回傳字串陣列。 */
export function commentSegments(line, file) {
  const trimmed = line.trimStart();
  const segments = [];
  // CSS 只有 /* */ 註解；行首 -- 是自訂屬性、# 是 id 選擇器，不是註解。
  const isCss = file.endsWith(".css");
  if (
    trimmed.startsWith("*") ||
    (!isCss && (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")))
  ) {
    segments.push(trimmed);
    return segments;
  }
  // 區塊/JSX 註解同行段
  for (const match of line.matchAll(/\/\*([\s\S]*?)\*\//g)) {
    segments.push(match[1]);
  }
  // 行尾 // 註解：前面須有空白或 ;,)} 且不是 URL（CSS 無此註解形式）
  const slash = isCss ? null : line.match(/(?:^|[\s;,)}])\/\/(?!\/)\s?(.*)$/);
  if (slash && !line.slice(0, slash.index).includes("://")) {
    segments.push(slash[1]);
  }
  // 行尾 # 註解（shell/YAML/env）
  if (/\.(sh|yml|yaml)$/.test(file) || file.endsWith(".env.example")) {
    const hash = line.match(/\s#\s(.*)$/);
    if (hash) segments.push(hash[1]);
  }
  // SQL/Lua 模板內的 -- 註解段（須含中文，避免誤抓運算式）
  const dash = isCss ? null : line.match(/(?:^|\s)--\s(.*)$/);
  if (dash && /[一-鿿]/.test(dash[1])) {
    segments.push(dash[1]);
  }
  return segments;
}

/** 檢查單一註解段，回傳違規理由陣列。 */
export function checkCommentSegment(segment) {
  const reasons = [];
  // 日期時間格式字串（HH:mm:ss）不是代號，先剝除。
  // KB 只在大小單位片語（gzip KB、數字+KB）放行，裸 KB 仍視為代號。
  const text = segment
    .replace(SQL_PHRASES, " ")
    .replace(/\bHH:(?:mm|MM):(?:ss|SS)\b/g, " ")
    .replace(/\bgzip KB\b/g, " ")
    .replace(/\d+(?:\.\d+)?\s?KB\b/g, " ")
    .replace(/\b[a-z]{2}-[A-Z]{2}\b/g, " "); // locale 代碼（de-DE）
  for (const match of text.matchAll(/(?<![A-Za-z0-9_%])([A-Z]{2})(?![A-Za-z0-9_])/g)) {
    if (!ALLOW_TWO_LETTER.has(match[1])) reasons.push(`階段代號 ${match[1]}`);
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_])(A[A-Z]{2})(?![A-Za-z0-9_])/g)) {
    if (!ALLOW_A_THREE.has(match[1])) reasons.push(`階段代號 ${match[1]}`);
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_])([A-Z]\d+)(?![A-Za-z0-9_])/g)) {
    if (!ALLOW_LETTER_DIGIT.has(match[1]) && !/^P\d{4}$/.test(match[1]))
      reasons.push(`子代號 ${match[1]}`);
  }
  for (const match of text.matchAll(/(?<![A-Za-z0-9_])([A-Z]{2,}-\d+)\b/g)) {
    if (!ALLOW_CODE_DASH.has(match[1]) && !/^CVE-\d+$/.test(match[1]))
      reasons.push(`票號 ${match[1]}`);
  }
  for (const match of text.matchAll(/(?<![\w#])#(\d{1,3})\b/g)) {
    reasons.push(`票號 #${match[1]}`);
  }
  if (/\bStage [A-Z]\b/.test(text) || /\bstage [A-Z]\b/.test(text)) {
    reasons.push("Stage 代號");
  }
  for (const pattern of RESIDUE_PATTERNS) {
    if (pattern.test(text)) reasons.push(`殘片 ${pattern.source}`);
  }
  // 註解開頭的 /代號 殘片（如 /SO：），排除 /api/ 路徑
  if (/^\s*(?:\/\/|#|\*|--)?\s*\/[A-Z]{1,3}[/：]/.test(segment)) {
    reasons.push("殘片 /代號");
  }
  return reasons;
}

/** 檢查單一檔案內容，回傳 {line, text, reasons} 陣列。 */
export function findViolations(file, content) {
  const violations = [];
  const isOpenApi = file.endsWith("openapi.yaml");
  const isJson = file.endsWith(".json");
  content.split("\n").forEach((line, index) => {
    const reasons = [];
    if (EXPLICIT_PATTERNS.some((pattern) => pattern.test(line))) {
      reasons.push("明確票號型態");
    }
    if (!isJson) {
      const segments = isOpenApi ? [line] : commentSegments(line, file);
      for (const segment of segments) {
        reasons.push(...checkCommentSegment(segment));
      }
    }
    if (reasons.length > 0) {
      violations.push({
        line: index + 1,
        text: line.trim().slice(0, 100),
        reasons: [...new Set(reasons)],
      });
    }
  });
  return violations;
}

function main() {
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
    // 守衛與其測試含型態範例，不掃自己
    if (file === "scripts/check-comment-tickets.mjs") continue;
    if (file === "scripts/check-comment-tickets.test.mjs") continue;
    for (const v of findViolations(file, readFileSync(file, "utf8"))) {
      violations.push(`${file}:${v.line}: [${v.reasons.join(", ")}] ${v.text}`);
    }
  }

  if (violations.length > 0) {
    console.error("註解含審查票號/階段代號，請改寫為現行行為與理由（票號寫 commit/PR）：");
    for (const violation of violations) console.error(`  ${violation}`);
    process.exit(1);
  }
  console.log(`comment ticket check ok (${files.length} files)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
