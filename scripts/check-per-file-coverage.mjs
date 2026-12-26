#!/usr/bin/env node
/**
 * 逐檔覆蓋門檻。
 *
 * 全域覆蓋率門檻擋不住「新增零覆蓋檔案」：大 codebase 的平均會把新檔
 * 稀釋掉。第一版用 git diff 只查變更檔，被辯論否決：push A 加零覆蓋檔
 * 變紅、push B 只改別檔 diff 就不含 A，變綠部署（永久假綠），且 base
 * 在 workflow_dispatch/depth=1 下取不到。改為每次檢查全部檔案：
 * - coverage map 內每個有可執行行的檔，lines 覆蓋率須 >= 下限（預設
 *   80%）；既有低覆蓋檔列入 scripts/coverage-baseline.json 逐檔基準，
 *   不得低於基準（基準只能往上調，補了測試請同步調高/移除該筆）。
 * - 磁碟上存在、屬 collectCoverageFrom 範圍、卻不在 coverage map 的檔
 *   視為 0%（新檔零覆蓋的典型形狀），除非內容為純型別/純 re-export。
 * - coverage map 在該前綴下一個檔都沒有 → 紅（路徑打錯不假綠）。
 * 排除規則對齊各 workspace 的 collectCoverageFrom（backend 另排除
 * scripts/ 與 types/；frontend 排除 __mocks__）。
 *
 * 用法：
 *   node scripts/check-per-file-coverage.mjs \
 *     --coverage backend/coverage/coverage-final.json --prefix backend/src
 *   [--baseline scripts/coverage-baseline.json] [--min 80]
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_MIN_LINES = 80;

// 對齊 collectCoverageFrom：backend/jest.config.js、frontend/jest.config.mjs
const EXCLUDED_BY_PREFIX = {
  // setupTests.ts 是 jest setup（setupFilesAfterEnv），非產品碼，不在 map
  "backend/src": [/\/scripts\//, /\/types\//, /\/setupTests\.ts$/],
  "frontend/src": [/\/__mocks__\//],
};
const COMMON_EXCLUDED = [
  /\.d\.ts$/,
  /\/__tests__\//,
  /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/,
  // Next 產生的型別檔（frontend collect 含 src/**，此檔無可執行行）
  /\/next-env\.d\.ts$/,
];

export function isCheckableSourceFile(file, prefix) {
  if (!file.startsWith(`${prefix}/`)) return false;
  if (!/\.(ts|tsx)$/.test(file)) return false;
  const excluded = [...COMMON_EXCLUDED, ...(EXCLUDED_BY_PREFIX[prefix] ?? [])];
  return !excluded.some((pattern) => pattern.test(file));
}

/** istanbul coverage-final.json 單檔條目 → lines 覆蓋百分比（無行視為 100）。 */
export function lineCoveragePercent(entry) {
  const statementMap = entry.statementMap ?? {};
  const statements = entry.s ?? {};
  const lineHits = new Map();
  for (const [id, loc] of Object.entries(statementMap)) {
    const line = loc?.start?.line;
    if (typeof line !== "number") continue;
    const hits = statements[id] ?? 0;
    lineHits.set(line, Math.max(lineHits.get(line) ?? 0, hits));
  }
  if (lineHits.size === 0) return 100;
  const covered = [...lineHits.values()].filter((hits) => hits > 0).length;
  return (covered / lineHits.size) * 100;
}

/**
 * 純型別/純 re-export 檔判斷（不在 coverage map 時的豁免）：去掉註解後，
 * 每個頂層敘述都屬 import、export ... from、export type/interface、
 * type/interface 宣告。保守判定：看不懂就回 false（判 0% 逼人處理）。
 */
export function isTypeOnlyOrReExport(source) {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .trim();
  if (!withoutComments) return true;
  // interface/type 宣告可含巢狀大括號，先整段移除再檢查殘餘敘述
  const withoutTypeDecls = withoutComments
    .replace(
      /export\s+(default\s+)?(interface|type)\s+[\s\S]*?(?=\n(?:export|import|const|function|class)\b|$)/g,
      ""
    )
    .trim();
  if (!withoutTypeDecls) return true;
  const statements = withoutTypeDecls
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
  return statements.every(
    (s) =>
      /^import\s/.test(s) ||
      /^export\s+(\{[\s\S]*\}|\*)\s+from\s/.test(s) ||
      /^export\s+type\s/.test(s) ||
      /^"use client"$/.test(s) ||
      /^"use server"$/.test(s)
  );
}

/**
 * 評估逐檔覆蓋。
 * coverageByRelPath: Map<repo 相對路徑, istanbul 條目>
 * diskFiles: 磁碟上 prefix 下的相對路徑清單；readSource(file) 讀內容。
 * baseline: { [file]: 基準百分比 }（只對低於 min 的既有檔有意義）。
 */
export function evaluatePerFileCoverage({
  coverageByRelPath,
  diskFiles,
  readSource,
  prefix,
  min,
  baseline,
}) {
  const failures = [];
  let checked = 0;
  const inMap = [...coverageByRelPath.keys()].filter((f) => isCheckableSourceFile(f, prefix));
  if (inMap.length === 0) {
    return {
      checked: 0,
      failures: [
        { file: prefix, percent: null, required: min, reason: "coverage map 無此 前綴檔案" },
      ],
    };
  }
  for (const file of inMap) {
    checked += 1;
    const percent = lineCoveragePercent(coverageByRelPath.get(file));
    const required = Math.min(min, baseline[file] ?? min);
    if (percent < required) {
      failures.push({ file, percent, required, reason: "低於逐檔下限/基準" });
    }
  }
  // 過期基準：檔案已刪或基準已達下限的豁免留著只會掩蓋清單膨脹，
  // 逼補測試者同步移除該筆。只查本 prefix 的基準（另一 workspace
  // 的基準由它自己的檢查負責）。
  const diskSet = new Set(diskFiles);
  for (const [file, required] of Object.entries(baseline)) {
    if (!file.startsWith(`${prefix}/`)) continue;
    if (!diskSet.has(file)) {
      failures.push({ file, percent: null, required, reason: "基準檔已不存在，請移除豁免" });
    } else if (required >= min) {
      failures.push({ file, percent: null, required, reason: "基準已達下限，請移除豁免" });
    }
  }
  for (const file of diskFiles) {
    if (!isCheckableSourceFile(file, prefix) || coverageByRelPath.has(file)) continue;
    if (isTypeOnlyOrReExport(readSource(file))) continue;
    checked += 1;
    failures.push({
      file,
      percent: null,
      required: Math.min(min, baseline[file] ?? min),
      reason: "不在 coverage map（疑零覆蓋新檔）",
    });
  }
  return { checked, failures };
}

export function parseArgs(argv) {
  const args = { min: DEFAULT_MIN_LINES, baseline: "scripts/coverage-baseline.json" };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--coverage") args.coverage = argv[++i];
    else if (flag === "--prefix") args.prefix = argv[++i];
    else if (flag === "--baseline") args.baseline = argv[++i];
    else if (flag === "--min") args.min = Number(argv[++i]);
    else throw new Error(`未知參數：${flag}`);
  }
  if (!args.coverage || !args.prefix) {
    throw new Error("必填：--coverage <coverage-final.json> --prefix <src 目錄>");
  }
  if (!Number.isFinite(args.min) || args.min < 0 || args.min > 100) {
    throw new Error(`--min 必須是 0-100，收到：${args.min}`);
  }
  return args;
}

function walkDiskFiles(dir, repoRoot) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) out.push(...walkDiskFiles(abs, repoRoot));
    else out.push(relative(repoRoot, abs).split("\\").join("/"));
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = process.cwd();
  const coverage = JSON.parse(readFileSync(resolve(args.coverage), "utf8"));
  const coverageByRelPath = new Map();
  for (const [absPath, entry] of Object.entries(coverage)) {
    coverageByRelPath.set(relative(repoRoot, absPath).split("\\").join("/"), entry);
  }
  let baseline = {};
  try {
    baseline = JSON.parse(readFileSync(resolve(args.baseline), "utf8")).files ?? {};
  } catch {
    console.log(`（無基準檔 ${args.baseline}，全部檔案套用 ${args.min}% 下限）`);
  }
  const { checked, failures } = evaluatePerFileCoverage({
    coverageByRelPath,
    diskFiles: walkDiskFiles(resolve(args.prefix), repoRoot),
    readSource: (file) => readFileSync(resolve(file), "utf8"),
    prefix: args.prefix,
    min: args.min,
    baseline,
  });
  console.log(`逐檔覆蓋：檢查 ${checked} 檔（${args.prefix}，lines 下限 ${args.min}%/基準）`);
  if (failures.length > 0) {
    for (const { file, percent, required, reason } of failures) {
      console.error(
        `::error title=逐檔覆蓋不足::${file} lines 覆蓋 ${
          percent === null ? "0%" : `${percent.toFixed(1)}%`
        }，要求 >= ${required}%（${reason}）。請補測試；既有低覆蓋檔補強後請調高 scripts/coverage-baseline.json 基準。`
      );
    }
    process.exit(1);
  }
  console.log("逐檔覆蓋通過。");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`::error title=逐檔覆蓋檢查失敗::${error.message}`);
    process.exit(1);
  }
}
