// SEC-3：production 相依漏洞掃描，high 以上未豁免者讓 CI 變紅並擋部署
// （ci.yml 的 audit job 是 deploy-backend 的 needs；audit.yml 每週也跑同一支）。
//
// 另外檢查 root package.json 的 overrides 是否真的反映在 package-lock.json
// （第 6 輪 YP）：VS 批次加入的 engine.io/socket.io-parser/es-toolkit/postcss
// 四項 override 曾未進 lock，增量 `npm install --package-lock-only` 與
// `npm update` 都回 up to date 不修正（機制未定論），等於宣稱修掉的 advisory
// 可能沒修到。npm ci 照 lock 裝、不會替我們抓這種不一致，所以在這裡逐節點
// 比對，違規一樣讓 CI 變紅。修法見 main() 的錯誤訊息。
//
// engine.io-client 刻意不加 override（第 6 輪 YT，2026-12-25 查證）：lock 鎖
// 6.6.4，是 frontend production 相依（socket.io-client 4.8.4 宣告 ~6.6.1），
// registry 最新為 6.6.9。engine.io 6.6.13 修的 GHSA-c8pq-854x-25q2
// （CVE-2026-144306，server polling POST chunk buffering）與
// GHSA-v775-f652-7rv6（CVE-2026-137200，server upgrade error）affected
// 只列 npm engine.io；GitHub Advisory API 以 affects=engine.io-client@6.6.4
// 查詢回空陣列，截至查證日未見 client 被列為 affected（本機 npm audit
// 端點 403，未以 audit 結果宣稱）。間接的 ws GHSA-37g9-w4hg-h9qr
// （8.x <8.23.0）實際安裝已是 root override 的 ws 8.23.4，且
// socket.io-adapter 同樣宣告 ws ~8.18.3，升 client 也拿不掉 ws override；
// 瀏覽器走 native WebSocket 不用 ws。6.6.4→6.6.9 瀏覽器版 diff 的修正
// （parseqs 的「=」、cookie jar、timer 上限）不在本站 websocket-first
// 路徑上（cookie jar 瀏覽器版為空函式、未傳 query），且含 Socket 類別
// 重構，無效益的 churn 不做。override 寫法原則（第 6 輪 ZB 定案）：
// 沿用最嚴要求方的運算子，只抬地板、不放寬天花板——上游 tilde 用 tilde
// （engine.io ~6.6.13、socket.io-parser ~4.2.8，天花板與上游相同）、
// 上游精確 pin 用精確版（effect、mysql2）、上游 caret 用 caret
// （brace-expansion@2、cross-spawn@7、es-toolkit）。例外：postcss 對
// next 的精確 pin 8.5.23 是放寬，但 frontend 直接宣告 ^8.5.35 且 CI
// 跑 next build，保留 caret；handlebars 精確版比 ts-jest 的 ^4.7.8 更嚴，
// 是刻意的安全地板；@types/react* 精確版是對齊 workspace 直接宣告、
// 防型別重複，不是安全地板；ws ~8.23.4 已突破 socket.io-adapter 與
// engine.io-client 的 ~8.18.3 上限（engine.io 6.6.13 本身要求
// ^8.23.0，非突破不可），tilde 只是不再往 minor 擴大突破。日後真有
// engine.io-client advisory 需要地板時，比照此原則用 ~6.6.x、不要 caret。
// prod 相依若出現 high 以上 advisory，CI audit 本來就會擋；
// moderate 不擋（既有門檻），但第 6 輪 AEL 起逐筆列為 warning 輸出，
// 不再完全無聲——只擋不報會讓 moderate 長期累積沒人知道。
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
  const warnings = [];
  for (const [name, vuln] of Object.entries(report.vulnerabilities)) {
    // AEL #38：moderate 不擋部署，但要收集輸出；low/info 維持不報。
    if (!BLOCKING_SEVERITIES.has(vuln?.severity) && vuln?.severity !== "moderate") continue;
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
    if (isAllowed) allowed.push(item);
    else if (vuln.severity === "moderate") warnings.push(item);
    else blocking.push(item);
  }
  return { blocking, allowed, warnings, expired };
}

// overrides 檢查刻意只支援目前實際用到的三種寫法：精確版（"4.7.9"）、
// major >= 1 的 caret（"^7.3.8"）與 tilde（"~6.6.13"，第 6 輪 ZB 加入，
// 沿用上游 tilde 要求方的天花板、只抬地板）。audit job 沒有跑 npm ci、
// import 不到 semver，與其自寫一套近似 semver，不如遇到 >=、||、
// prerelease、巢狀物件、$ref 等未支援寫法直接 throw，逼人擴充這裡
// 而不是默默漏檢。
function parseVersion(version, where) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? "");
  if (!match) {
    throw new Error(
      `${where} 的版本「${version}」不是 x.y.z，overrides 檢查未支援，請擴充檢查邏輯`
    );
  }
  return match.slice(1).map(Number);
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function satisfiesOverride(version, override, where) {
  const actual = parseVersion(version, where);
  if (override.startsWith("~")) {
    const base = parseVersion(override.slice(1), where);
    return actual[0] === base[0] && actual[1] === base[1] && actual[2] >= base[2];
  }
  if (override.startsWith("^")) {
    const base = parseVersion(override.slice(1), where);
    if (base[0] < 1) {
      throw new Error(
        `${where} 的 override「${override}」是 ^0.x，overrides 檢查未支援，請擴充檢查邏輯`
      );
    }
    if (actual[0] !== base[0]) return false;
    if (actual[1] !== base[1]) return actual[1] > base[1];
    return actual[2] >= base[2];
  }
  parseVersion(override, where);
  return version === override;
}

// override key 可能是 "engine.io"、"@types/react" 或帶 selector 的
// "brace-expansion@2"（只約束解析到該 major 的實例）。selector 語意是近似：
// npm 看的是要求方範圍與 selector 是否有交集，這裡以 lock 節點的 major
// 判斷，不會誤報、但可能漏報（例如要求 >=2 卻解析到 5.x 時不會檢查）；
// 目前 lock 沒有這種情況。
function parseOverrideKey(key) {
  const at = key.lastIndexOf("@");
  if (at > 0) {
    const selector = key.slice(at + 1);
    if (/^\d+$/.test(selector)) {
      return { name: key.slice(0, at), major: Number(selector) };
    }
    throw new Error(
      `override「${key}」的 selector 不是單一 major，overrides 檢查未支援，請擴充檢查邏輯`
    );
  }
  return { name: key, major: null };
}

export function findOverrideViolations(overrides, lockPackages) {
  const violations = [];
  const warnings = [];
  for (const [key, override] of Object.entries(overrides ?? {})) {
    if (typeof override !== "string") {
      throw new Error(
        `override「${key}」不是字串（巢狀物件/$ref），overrides 檢查未支援，請擴充檢查邏輯`
      );
    }
    const { name, major } = parseOverrideKey(key);
    for (const [path, entry] of Object.entries(lockPackages ?? {})) {
      // 節點名稱取路徑 node_modules 之後的部分，不要用 entry.name（alias 節點的 name 與路徑不同）
      const marker = "node_modules/";
      const index = path.lastIndexOf(marker);
      if (index === -1 || path.slice(index + marker.length) !== name) continue;
      if (entry?.link) continue;
      if (major !== null && parseVersion(entry?.version, path)[0] !== major) continue;
      if (entry?.inBundle) {
        warnings.push(
          `${path}@${entry.version} 是 inBundle 節點，未檢查 override「${key}: ${override}」`
        );
        continue;
      }
      if (!satisfiesOverride(entry?.version, override, path)) {
        violations.push({ path, name, version: entry?.version, override: `${key}: ${override}` });
      }
    }
  }
  return { violations, warnings };
}

// 守門檢查（第 6 輪 ZB）：override 會取代要求方的整個宣告範圍，寫法收緊
// （tilde／精確版）後，上游日後升級要求方（socket.io 改宣告 ~6.7.0、
// prisma 改 pin effect 3.23.0）時，舊 override 可能把相依靜默壓在舊版、
// 與要求方不相容，而 findOverrideViolations 只比對 lock 與 override、
// 看不出來。這裡逐邊檢查：要求方宣告的範圍（dependencies／
// devDependencies／optionalDependencies／非 optional 的
// peerDependencies）實際解析到的 lock 節點，版本是否被壓到宣告下限
// 以下。判定：版本不滿足任何一個 || 分支、且低於各分支下限的最大值
// 才算壓舊——高於宣告（如 postcss 8.5.35 對 next 的精確 pin 8.5.23）
// 是 override 抬地板的本意，不報；^6.0.0 || ^8.0.0 配 7.x 這種落在
// 分支空隙的也抓得到。宣告範圍只支援目前 lock 實際出現的 *、精確、
// ^x.y.z、~x.y.z 與其 || 組合，看不懂直接 throw（由 checkOverrides
// catch 後讓 audit job 變紅、不中斷 npm audit 本身）。
function parseDeclaredBranch(branch, where) {
  const trimmed = branch.trim();
  if (trimmed === "*") return { operator: "*", base: [0, 0, 0] };
  const match = /^([\^~]?)(\d+)\.(\d+)\.(\d+)$/.exec(trimmed);
  if (!match) {
    throw new Error(
      `${where} 的宣告範圍「${trimmed}」不是 *、x.y.z、^x.y.z 或 ~x.y.z，` +
        "overrides 守門檢查未支援，請擴充檢查邏輯"
    );
  }
  return { operator: match[1], base: match.slice(2).map(Number) };
}

function satisfiesDeclaredBranch(actual, { operator, base }) {
  if (operator === "*") return true;
  if (compareVersions(actual, base) < 0) return false;
  if (operator === "") return compareVersions(actual, base) === 0;
  if (operator === "~") return actual[0] === base[0] && actual[1] === base[1];
  // caret：^1.2.3 <2.0.0、^0.2.3 <0.3.0、^0.0.3 <0.0.4
  if (base[0] > 0) return actual[0] === base[0];
  if (base[1] > 0) return actual[0] === 0 && actual[1] === base[1];
  return compareVersions(actual, base) === 0;
}

function isHeldBack(actual, declared, where) {
  const branches = declared.split("||").map((branch) => parseDeclaredBranch(branch, where));
  if (branches.some((branch) => satisfiesDeclaredBranch(actual, branch))) return false;
  const maxLower = branches.reduce(
    (max, branch) => (compareVersions(branch.base, max) > 0 ? branch.base : max),
    [0, 0, 0]
  );
  return compareVersions(actual, maxLower) < 0;
}

// 要求方實際解析到的節點：比照 node_modules 逐層往上找最近的
// node_modules/<name>（frontend 先看 frontend/node_modules、再看 root；
// backend/node_modules/socket.io 逐層退到 root）。dir 本身以
// node_modules 結尾或為 node_modules/@scope 時，該層的
// node_modules/<name> 不是合法候選，跳過。
function resolveLockNode(lockPackages, requirerPath, name) {
  let dir = requirerPath;
  for (;;) {
    const isNodeModulesDir = dir === "node_modules" || dir.endsWith("/node_modules");
    const isScopeDir = /(^|\/)node_modules\/@[^/]+$/.test(dir);
    if (!isNodeModulesDir && !isScopeDir) {
      const candidate = dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`;
      if (lockPackages[candidate]) return candidate;
    }
    if (!dir) return null;
    const slash = dir.lastIndexOf("/");
    dir = slash === -1 ? "" : dir.slice(0, slash);
  }
}

export function findHeldBackOverrides(overrides, lockPackages) {
  const violations = [];
  const warnings = [];
  const seen = new Set();
  for (const key of Object.keys(overrides ?? {})) {
    const { name, major } = parseOverrideKey(key);
    for (const [path, entry] of Object.entries(lockPackages ?? {})) {
      const fields = ["dependencies", "devDependencies", "optionalDependencies"];
      // 非 optional 的 peer 一併檢查（例如 @types/react-dom 的 peer
      // ^19.2.0，日後抬高而 @types/react override 沒跟上要抓得到）；
      // optional peer 不裝也合法，不檢查。
      if (
        entry?.peerDependencies?.[name] !== undefined &&
        entry?.peerDependenciesMeta?.[name]?.optional !== true
      ) {
        fields.push("peerDependencies");
      }
      for (const field of fields) {
        const declared = entry?.[field]?.[name];
        if (declared === undefined) continue;
        // 同一要求方在 dependencies 與 peerDependencies 宣告同範圍
        // （vitest 的 vite）只檢查一次。
        const edgeKey = `${path} ${name} ${declared}`;
        if (seen.has(edgeKey)) continue;
        seen.add(edgeKey);
        const resolvedPath = resolveLockNode(lockPackages, path, name);
        if (!resolvedPath) {
          // optional 相依沒裝是合法的；其餘解析不到只警告，lock 真缺
          // 節點 npm ci 自己會抓，不在這裡誤報變紅。
          if (field !== "optionalDependencies") {
            warnings.push(
              `${path || "(root)"} 宣告 ${name}@${declared}，但 lock 解析不到節點，未檢查是否被 override 壓舊`
            );
          }
          continue;
        }
        const resolved = lockPackages[resolvedPath];
        if (resolved?.link) continue;
        // selector 只約束該 major 的節點，其他 major 的邊壓舊不是
        // 這個 override 的責任（brace-expansion@2 不管 5.x／1.x）。
        if (major !== null && parseVersion(resolved?.version, resolvedPath)[0] !== major) continue;
        if (resolved?.inBundle) {
          warnings.push(
            `${resolvedPath}@${resolved.version} 是 inBundle 節點，未檢查是否被 override「${key}」壓舊`
          );
          continue;
        }
        const where = `${path || "(root)"} 宣告 ${name}`;
        if (isHeldBack(parseVersion(resolved?.version, resolvedPath), declared, where)) {
          violations.push({
            requirer: path || "(root)",
            name,
            declared,
            path: resolvedPath,
            version: resolved?.version,
            override: key,
          });
        }
      }
    }
  }
  return { violations, warnings };
}

function parseArgs(argv) {
  const args = {
    allowlist: ".github/audit-allowlist.json",
    auditJson: null,
    today: null,
    packageJson: "package.json",
    lockfile: "package-lock.json",
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--allowlist") args.allowlist = argv[++i];
    else if (argv[i] === "--audit-json") args.auditJson = argv[++i];
    else if (argv[i] === "--today") args.today = argv[++i];
    else if (argv[i] === "--package-json") args.packageJson = argv[++i];
    else if (argv[i] === "--lockfile") args.lockfile = argv[++i];
    else throw new Error(`未知參數：${argv[i]}`);
  }
  return args;
}

// npm audit 參數（第 6 輪 ADI）：--offline=false 不可省。npm 在 offline
// 設定（.npmrc 或 npm_config_offline）下不連 registry、直接回一份
// auditReportVersion 2 的零漏洞合法報告（2026-12-26 本機實測），格式
// 斷言全過、等於假綠；明寫 false 讓參數壓過環境設定、強制真的掃。
// AEL #38：不帶 --audit-level。exit code 本就由本腳本依 evaluateAudit
// 自決（npm 非零被忽略、JSON 有效才算掃描成功），audit-level 只會讓
// npm 端的門檻與腳本分級重複且可能不一致；moderate 要能進報告輸出。
export const NPM_AUDIT_ARGS = [
  "audit",
  "--package-lock-only",
  "--omit=dev",
  "--offline=false",
  "--json",
];

// 報告格式守門（第 6 輪 ADI，ADE 交接）：evaluateAudit 只認
// auditReportVersion 2 的 vulnerabilities/metadata 形狀（npm 7+；本機
// npm 10.9.4 arborist audit-report.js 的 getter 回 2）。npm 未來改格式
// （版號 3、欄位改名）時若只查 metadata 存在，vulnerabilities 讀不到
// 會被當零漏洞假綠，所以版號與形狀不符一律 throw、人工更新解析邏輯
// 後再放行。另比對 metadata 的 high/critical 筆數與實際解析筆數：
// evaluateAudit 遇到不認得的 severity 會靜默跳過，計數對不上就代表
// 有條目沒被正確分類（total 出自同一個 Map、比對近乎恆真，不比）。
export function validateAuditReport(report) {
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new Error("npm audit 輸出不是物件，掃描失敗");
  }
  if (report.error) {
    throw new Error(`npm audit 掃描失敗：${JSON.stringify(report.error).slice(0, 500)}`);
  }
  if (report.auditReportVersion !== 2) {
    throw new Error(
      `npm audit 報告 auditReportVersion=${JSON.stringify(report.auditReportVersion)}，` +
        "不是預期的 2：可能是掃描未完成，或 npm 已改報告格式，" +
        "請人工確認後更新 scripts/audit-production-deps.mjs 的解析邏輯，不要直接放行"
    );
  }
  if (
    !report.vulnerabilities ||
    typeof report.vulnerabilities !== "object" ||
    Array.isArray(report.vulnerabilities)
  ) {
    throw new Error("npm audit 報告缺 vulnerabilities 物件，格式不符 auditReportVersion 2");
  }
  const counts = report.metadata?.vulnerabilities;
  if (!counts || typeof counts !== "object") {
    throw new Error("npm audit 報告缺 metadata.vulnerabilities，格式不符 auditReportVersion 2");
  }
  // AEL #38：moderate 也進輸出，計數一併比對，漏算一樣不可信。
  for (const level of [...BLOCKING_SEVERITIES, "moderate"]) {
    const parsed = Object.values(report.vulnerabilities).filter(
      (vuln) => vuln?.severity === level
    ).length;
    if (counts[level] !== parsed) {
      throw new Error(
        `npm audit 報告 metadata 的 ${level} 筆數（${counts[level]}）與 vulnerabilities ` +
          `實際 ${level} 筆數（${parsed}）不符，可能有不認得的 severity 被漏算，掃描結果不可信`
      );
    }
  }
  return report;
}

function loadReport(auditJsonPath) {
  let raw;
  if (auditJsonPath) {
    raw = readFileSync(auditJsonPath, "utf8");
  } else {
    const result = spawnSync("npm", NPM_AUDIT_ARGS, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw new Error(`npm audit 執行失敗：${result.error.message}`);
    raw = result.stdout;
    // 有漏洞時 npm audit 本來就回非零，JSON 有效才算掃描成功；
    // 下面解析失敗或格式不符就視為掃描失敗，一律變紅，不假裝通過。
  }
  let report;
  try {
    report = JSON.parse(raw);
  } catch {
    throw new Error("npm audit 輸出不是有效 JSON，掃描失敗");
  }
  return validateAuditReport(report);
}

function checkOverrides(args) {
  // 檢查本身 throw（未支援的 override／宣告寫法）也要讓 audit job 變紅，
  // 但不能中斷 main() 後面的 npm audit，所以在這裡 catch 成回傳 false。
  try {
    const packageJson = JSON.parse(readFileSync(args.packageJson, "utf8"));
    const lockfile = JSON.parse(readFileSync(args.lockfile, "utf8"));
    const reflected = findOverrideViolations(packageJson.overrides, lockfile.packages);
    const heldBack = findHeldBackOverrides(packageJson.overrides, lockfile.packages);
    for (const warning of [...reflected.warnings, ...heldBack.warnings]) {
      console.log(`::warning title=overrides 檢查略過::${warning}`);
    }
    if (reflected.violations.length === 0 && heldBack.violations.length === 0) {
      console.log(
        "overrides 檢查：package-lock.json 所有節點都滿足 root overrides，且沒有相依被 override 壓在要求方宣告下限以下"
      );
      return true;
    }
    if (reflected.violations.length > 0) {
      console.error(
        "::error title=overrides 未反映於 lockfile::以下 lock 節點不滿足 root package.json 的 overrides："
      );
      for (const violation of reflected.violations) {
        console.error(`- ${violation.path}@${violation.version}（override ${violation.override}）`);
      }
      console.error(
        "注意：增量 npm install / npm update 可能回 up to date 而不修正（第 6 輪 YP 實測）。" +
          "修法：在乾淨複本刪掉 package-lock.json 全量重產 npm install --package-lock-only，" +
          "只把違規套件的條目（含其相依增刪造成的孤兒節點）移植回現行 lock，逐項 diff 確認無其他版本漂移，" +
          "再跑本檢查與 npm ci 驗證；不要直接提交全量重產的 lock（會夾帶大量無關升級）。"
      );
    }
    if (heldBack.violations.length > 0) {
      console.error(
        "::error title=override 壓舊相依::以下相依被 root overrides 壓在要求方宣告下限以下（上游升級要求方後 override 已過時）："
      );
      for (const violation of heldBack.violations) {
        console.error(
          `- ${violation.requirer} 宣告 ${violation.name}@${violation.declared}，` +
            `實際解析 ${violation.path}@${violation.version}（override ${violation.override}）`
        );
      }
      console.error(
        "修法：優先抬高該 override 到滿足宣告的版本並同步移植 lock 條目（流程同上）；" +
          "若要移除 override，必須在同一個 commit 更新 lock 節點，並以 npm ls <套件> 確認沒有 invalid，" +
          "否則兩項檢查都不再看該套件、可能靜默留在舊版。"
      );
    }
    return false;
  } catch (error) {
    console.error(`::error title=overrides 檢查失敗::${error.message}`);
    return false;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const today = args.today ?? new Date().toISOString().slice(0, 10);
  // overrides 檢查先跑、且不因 audit 端點失敗而被跳過；兩邊結果都收集完才決定 exit code
  const overridesOk = checkOverrides(args);
  const allowlist = JSON.parse(readFileSync(args.allowlist, "utf8"));
  let report;
  try {
    report = loadReport(args.auditJson);
  } catch (error) {
    console.error(`::error title=npm audit::${error.message}`);
    process.exit(1);
  }
  const { blocking, allowed, warnings, expired } = evaluateAudit(report, allowlist, today);

  for (const entry of expired) {
    console.log(
      `::warning title=audit allowlist 已過期::${entry.package ?? entry.advisory} 的豁免已於 ${entry.expires} 過期，不再豁免`
    );
  }
  for (const item of allowed) {
    console.log(`allowlist 豁免中：${item.name}（${item.severity}）`);
  }
  // AEL #38：moderate 彙總成一則 ::warning::（逐筆會擠掉其他警告的
  // 顯示額度），明細走一般 log；不擋部署，blocking 存在時也要先印
  // 再 exit。套件名跳脫 %/CR/LF 防 workflow command 注入。
  if (warnings.length > 0) {
    const names = warnings.map((item) => item.name.replace(/[%\r\n]/g, " ")).join(", ");
    console.log(
      `::warning title=production 相依 moderate 漏洞::${warnings.length} 筆 moderate（不擋部署）：${names}`
    );
    for (const item of warnings) {
      const detail = item.advisories
        .map((a) => `advisory ${a.source} ${a.title ?? ""} ${a.url ?? ""}`.trim())
        .join("; ");
      console.log(`- moderate：${item.name}${detail ? `（${detail}）` : ""}`);
    }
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
  if (!overridesOk) process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`::error title=npm audit::${error.message}`);
    process.exit(1);
  }
}
