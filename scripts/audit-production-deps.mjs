// SEC-3：production 相依漏洞掃描，high 以上未豁免者讓 CI 變紅並擋部署
// （ci.yml 的 audit job 是 deploy-backend 的 needs；audit.yml 每週也跑同一支）。
//
// 例外機制（有期限 allowlist）：.github/audit-allowlist.json，格式為陣列，
// 每筆必須有 expires（YYYY-MM-DD）與 reason，且至少指定 package 或 advisory
// （npm advisory 的 source id，優先用 advisory，範圍最小）：
//   [{ "advisory": 1234567, "expires": "2026-01-31", "reason": "上游未修，已評估不可利用" }]
// 過期或格式錯誤的條目不豁免（格式錯誤直接失敗），到期必須修掉或重新評估
// 後更新期限，不能無限期擱置。
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const BLOCKING_SEVERITIES = new Set(["high", "critical"]);

export function validateAllowlist(allowlist) {
  if (!Array.isArray(allowlist)) {
    throw new Error("audit allowlist 必須是 JSON 陣列");
  }
  for (const [index, entry] of allowlist.entries()) {
    const where = `audit allowlist 第 ${index + 1} 筆`;
    if (!entry || typeof entry !== "object") throw new Error(`${where} 不是物件`);
    if (entry.package === undefined && entry.advisory === undefined) {
      throw new Error(`${where} 必須指定 package 或 advisory`);
    }
    if (entry.package !== undefined && typeof entry.package !== "string") {
      throw new Error(`${where} 的 package 必須是字串`);
    }
    if (entry.advisory !== undefined && typeof entry.advisory !== "number") {
      throw new Error(`${where} 的 advisory 必須是數字（npm advisory source id）`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.expires ?? "")) {
      throw new Error(`${where} 必須有 expires（YYYY-MM-DD），不接受無期限豁免`);
    }
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      throw new Error(`${where} 必須有 reason 說明豁免理由`);
    }
  }
  return allowlist;
}

export function evaluateAudit(report, allowlist, today) {
  validateAllowlist(allowlist);
  const active = allowlist.filter((entry) => entry.expires >= today);
  const expired = allowlist.filter((entry) => entry.expires < today);
  const allowedPackages = new Set(
    active.filter((entry) => entry.package).map((entry) => entry.package)
  );
  const allowedAdvisories = new Set(
    active.filter((entry) => entry.advisory !== undefined).map((entry) => entry.advisory)
  );

  const blocking = [];
  const allowed = [];
  for (const [name, vuln] of Object.entries(report?.vulnerabilities ?? {})) {
    if (!BLOCKING_SEVERITIES.has(vuln?.severity)) continue;
    const advisories = (vuln.via ?? []).filter((via) => via && typeof via === "object");
    const isAllowed =
      allowedPackages.has(name) ||
      (advisories.length > 0 && advisories.every((via) => allowedAdvisories.has(via.source)));
    const item = {
      name,
      severity: vuln.severity,
      advisories: advisories.map((via) => ({
        source: via.source,
        title: via.title,
        url: via.url,
      })),
    };
    (isAllowed ? allowed : blocking).push(item);
  }
  return { blocking, allowed, expired };
}

function parseArgs(argv) {
  const args = { allowlist: ".github/audit-allowlist.json", auditJson: null, today: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--allowlist") args.allowlist = argv[++i];
    else if (argv[i] === "--audit-json") args.auditJson = argv[++i];
    else if (argv[i] === "--today") args.today = argv[++i];
    else throw new Error(`未知參數：${argv[i]}`);
  }
  return args;
}

function loadReport(auditJsonPath) {
  let raw;
  if (auditJsonPath) {
    raw = readFileSync(auditJsonPath, "utf8");
  } else {
    const result = spawnSync(
      "npm",
      ["audit", "--package-lock-only", "--omit=dev", "--audit-level=high", "--json"],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
    );
    if (result.error) throw new Error(`npm audit 執行失敗：${result.error.message}`);
    raw = result.stdout;
    // 有漏洞時 npm audit 本來就回非零，JSON 有效才算掃描成功；
    // 下面解析失敗或缺 metadata 就視為掃描失敗，一律變紅，不假裝通過。
  }
  let report;
  try {
    report = JSON.parse(raw);
  } catch {
    throw new Error("npm audit 輸出不是有效 JSON，掃描失敗");
  }
  if (report.error || !report.metadata?.vulnerabilities) {
    throw new Error(`npm audit 掃描失敗：${JSON.stringify(report.error ?? report).slice(0, 500)}`);
  }
  return report;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const today = args.today ?? new Date().toISOString().slice(0, 10);
  const allowlist = JSON.parse(readFileSync(args.allowlist, "utf8"));
  const report = loadReport(args.auditJson);
  const { blocking, allowed, expired } = evaluateAudit(report, allowlist, today);

  for (const entry of expired) {
    console.log(
      `::warning title=audit allowlist 已過期::${entry.package ?? entry.advisory} 的豁免已於 ${entry.expires} 過期，不再豁免`
    );
  }
  for (const item of allowed) {
    console.log(`allowlist 豁免中：${item.name}（${item.severity}）`);
  }
  if (blocking.length > 0) {
    console.error("production 相依有未豁免的 high 以上漏洞：");
    for (const item of blocking) {
      const detail = item.advisories
        .map((a) => `advisory ${a.source} ${a.title ?? ""} ${a.url ?? ""}`.trim())
        .join("; ");
      console.error(`- ${item.name}（${item.severity}）${detail ? `：${detail}` : ""}`);
    }
    console.error(
      "請升級相依修復；暫時無法修復時，在 .github/audit-allowlist.json 加有期限（expires）與理由（reason）的豁免。"
    );
    process.exit(1);
  }
  console.log("npm audit：production 相依無未豁免的 high 以上漏洞");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`::error title=npm audit::${error.message}`);
    process.exit(1);
  }
}
