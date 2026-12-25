import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  evaluateAudit,
  findHeldBackOverrides,
  findOverrideViolations,
  validateAllowlist,
} from "./audit-production-deps.mjs";

const TODAY = "2026-12-25";
const reportWith = (vulnerabilities) => ({
  vulnerabilities,
  metadata: { vulnerabilities: { high: 1, critical: 0, total: 1 } },
});
const highVuln = {
  severity: "high",
  via: [{ source: 1234567, title: "範例漏洞", url: "https://example.invalid/1" }],
};

test("未豁免的 high 漏洞會擋下", () => {
  const { blocking, allowed } = evaluateAudit(reportWith({ foo: highVuln }), [], TODAY);
  assert.equal(blocking.length, 1);
  assert.equal(allowed.length, 0);
});

test("advisory 豁免未過期時放行，過期後重新擋下", () => {
  const entry = { advisory: 1234567, expires: "2026-12-31", reason: "上游未修" };
  assert.equal(evaluateAudit(reportWith({ foo: highVuln }), [entry], TODAY).blocking.length, 0);
  const expiredResult = evaluateAudit(
    reportWith({ foo: highVuln }),
    [{ ...entry, expires: "2026-12-24" }],
    TODAY
  );
  assert.equal(expiredResult.blocking.length, 1);
  assert.equal(expiredResult.expired.length, 1);
});

test("package 豁免涵蓋傳遞相依（via 為字串）", () => {
  const report = reportWith({ bar: { severity: "critical", via: ["foo"] } });
  const entry = { package: "bar", expires: "2027-01-31", reason: "評估不可利用" };
  assert.equal(evaluateAudit(report, [entry], TODAY).blocking.length, 0);
});

test("moderate 以下不擋", () => {
  const report = reportWith({ foo: { severity: "moderate", via: [] } });
  assert.equal(evaluateAudit(report, [], TODAY).blocking.length, 0);
});

test("allowlist 缺 expires 或 reason 直接失敗，不接受無期限豁免", () => {
  assert.throws(() => validateAllowlist([{ advisory: 1, reason: "x" }]), /expires/);
  assert.throws(() => validateAllowlist([{ advisory: 1, expires: "2027-01-01" }]), /reason/);
  assert.throws(
    () => validateAllowlist([{ expires: "2027-01-01", reason: "x" }]),
    /package 或 advisory/
  );
});

// 第 6 輪 YP：overrides 曾未反映於 lock（engine.io 等四項），增量 npm install
// 不會修正，這組測試守住檢查邏輯本身；真實檔案的檢查在 audit 腳本 main()
// 跑（CI audit job），這裡只用合成案例與「把真實 lock 改回舊版」的對照組，
// 避免測試步驟先紅、遮住 main() 的修復提示。
test("overrides 未反映於 lock 節點時抓出違規（含巢狀節點）", () => {
  const { violations } = findOverrideViolations(
    { "engine.io": "^6.6.13", postcss: "^8.5.35", handlebars: "4.7.9" },
    {
      "node_modules/engine.io": { version: "6.6.5" },
      "node_modules/postcss": { version: "8.5.35" },
      "frontend/node_modules/next/node_modules/postcss": { version: "8.5.23" },
      "node_modules/handlebars": { version: "4.7.9" },
    }
  );
  assert.deepEqual(
    violations.map((v) => `${v.path}@${v.version}`),
    ["node_modules/engine.io@6.6.5", "frontend/node_modules/next/node_modules/postcss@8.5.23"]
  );
});

test("caret override 接受同 major 的較新版、拒絕跨 major 與較舊版", () => {
  const packages = (version) => ({ "node_modules/ws": { version } });
  assert.equal(findOverrideViolations({ ws: "^8.23.4" }, packages("8.24.0")).violations.length, 0);
  assert.equal(findOverrideViolations({ ws: "^8.23.4" }, packages("9.0.0")).violations.length, 1);
  assert.equal(findOverrideViolations({ ws: "^8.23.4" }, packages("8.23.3")).violations.length, 1);
});

test("帶 major selector 的 override 只約束該 major 的節點", () => {
  const { violations } = findOverrideViolations(
    { "brace-expansion@2": "^2.1.8" },
    {
      "node_modules/brace-expansion": { version: "1.1.22" },
      "node_modules/glob/node_modules/brace-expansion": { version: "2.1.0" },
      "backend/node_modules/brace-expansion": { version: "5.1.6" },
    }
  );
  assert.deepEqual(
    violations.map((v) => v.path),
    ["node_modules/glob/node_modules/brace-expansion"]
  );
});

test("scoped 套件以路徑名稱比對，link 節點略過", () => {
  const { violations } = findOverrideViolations(
    { "@types/react": "19.2.14" },
    {
      "node_modules/@types/react": { version: "19.2.14" },
      "frontend/node_modules/@types/react": { version: "19.0.0", link: true },
    }
  );
  assert.equal(violations.length, 0);
});

test("tilde override 接受同 minor 的 patch 更新、拒絕跨 minor 與較舊版", () => {
  const packages = (version) => ({ "node_modules/ws": { version } });
  assert.equal(findOverrideViolations({ ws: "~8.23.4" }, packages("8.23.4")).violations.length, 0);
  assert.equal(findOverrideViolations({ ws: "~8.23.4" }, packages("8.23.5")).violations.length, 0);
  assert.equal(findOverrideViolations({ ws: "~8.23.4" }, packages("8.23.3")).violations.length, 1);
  assert.equal(findOverrideViolations({ ws: "~8.23.4" }, packages("8.24.0")).violations.length, 1);
  assert.equal(findOverrideViolations({ ws: "~8.23.4" }, packages("9.23.4")).violations.length, 1);
  // 只比 patch 的錯誤實作會放行 8.22.9（patch 9 >= 4），必須擋下
  assert.equal(findOverrideViolations({ ws: "~8.23.4" }, packages("8.22.9")).violations.length, 1);
  assert.throws(() => findOverrideViolations({ ws: "~8.23" }, packages("8.23.4")), /未支援/);
  assert.throws(
    () => findOverrideViolations({ ws: "~8.23.4-beta.1" }, packages("8.23.4")),
    /未支援/
  );
});

test("未支援的 override 寫法直接 throw，不默默漏檢", () => {
  const packages = { "node_modules/foo": { version: "1.0.0" } };
  assert.throws(() => findOverrideViolations({ foo: ">=1.0.0" }, packages), /未支援/);
  assert.throws(() => findOverrideViolations({ foo: "^1.0.0 || ^2.0.0" }, packages), /未支援/);
  assert.throws(() => findOverrideViolations({ foo: "^0.2.0" }, packages), /未支援/);
  assert.throws(() => findOverrideViolations({ foo: { bar: "1.0.0" } }, packages), /未支援/);
});

// 第 6 輪 ZB 守門檢查：override 收緊（tilde／精確版）後，上游升級要求方
// 時舊 override 可能把相依壓在宣告下限以下，逐邊檢查要抓得到。
test("守門：要求方宣告下限高於解析版本時抓出壓舊（engine.io／effect／vite 變異）", () => {
  const cases = [
    {
      overrides: { "engine.io": "~6.6.13" },
      packages: {
        "backend/node_modules/socket.io": {
          version: "4.8.4",
          dependencies: { "engine.io": "~6.7.0" },
        },
        "node_modules/engine.io": { version: "6.6.13" },
      },
    },
    {
      overrides: { effect: "3.22.6" },
      packages: {
        "node_modules/@prisma/config": { version: "7.10.1", dependencies: { effect: "3.23.0" } },
        "node_modules/effect": { version: "3.22.6" },
      },
    },
    {
      overrides: { vite: "^7.3.8" },
      packages: {
        extension: { version: "0.0.0", devDependencies: { vite: "^7.4.0" } },
        "node_modules/vite": { version: "7.3.8" },
      },
    },
  ];
  for (const { overrides, packages } of cases) {
    const { violations } = findHeldBackOverrides(overrides, packages);
    assert.equal(violations.length, 1);
  }
});

test("守門：版本高於或滿足宣告不報（抬地板本意、*、|| 放寬）", () => {
  const packages = {
    "backend/node_modules/socket.io": {
      version: "4.8.4",
      dependencies: { "engine.io": "~6.6.0" },
    },
    "node_modules/engine.io": { version: "6.6.13" },
    "frontend/node_modules/next": { version: "16.5.3", dependencies: { postcss: "8.5.23" } },
    "node_modules/postcss": { version: "8.5.35" },
    "node_modules/@visx/event": { version: "4.0.1", dependencies: { "@types/react": "*" } },
    "node_modules/@types/react": { version: "19.2.14" },
    "node_modules/vitest": {
      version: "4.1.12",
      dependencies: { vite: "^5.0.0 || ^6.0.0" },
    },
    "node_modules/vite": { version: "7.3.8" },
  };
  const overrides = {
    "engine.io": "~6.6.13",
    postcss: "^8.5.35",
    "@types/react": "19.2.14",
    vite: "^7.3.8",
  };
  assert.deepEqual(findHeldBackOverrides(overrides, packages), { violations: [], warnings: [] });
});

test("守門：|| 分支空隙與同 major 壓舊都抓得到", () => {
  const packages = (declared) => ({
    "node_modules/vitest": { version: "4.1.12", dependencies: { vite: declared } },
    "node_modules/vite": { version: "7.3.8" },
  });
  const overrides = { vite: "^7.3.8" };
  assert.equal(
    findHeldBackOverrides(overrides, packages("^6.0.0 || ^7.4.0 || ^8.0.0")).violations.length,
    1
  );
  assert.equal(findHeldBackOverrides(overrides, packages("^6.0.0 || ^8.0.0")).violations.length, 1);
  assert.equal(
    findHeldBackOverrides(overrides, packages("^6.0.0 || ^7.0.0 || ^8.0.0")).violations.length,
    0
  );
});

test("守門：解析取最近的巢狀節點，不被 hoisted 節點遮住", () => {
  const overrides = { ws: "~8.23.4" };
  const requirer = {
    "frontend/node_modules/foo": { version: "1.0.0", dependencies: { ws: "^8.24.0" } },
  };
  const nestedOld = {
    ...requirer,
    "frontend/node_modules/ws": { version: "8.23.4" },
    "node_modules/ws": { version: "8.24.0" },
  };
  const { violations } = findHeldBackOverrides(overrides, nestedOld);
  assert.deepEqual(
    violations.map((v) => v.path),
    ["frontend/node_modules/ws"]
  );
  const nestedNew = {
    ...requirer,
    "frontend/node_modules/ws": { version: "8.24.0" },
    "node_modules/ws": { version: "8.23.4" },
  };
  assert.equal(findHeldBackOverrides(overrides, nestedNew).violations.length, 0);
});

test("守門：selector 只檢查該 major 的邊", () => {
  const overrides = { "brace-expansion@2": "^2.1.8" };
  const otherMajor = {
    "backend/node_modules/minimatch": {
      version: "10.2.4",
      dependencies: { "brace-expansion": "^5.2.0" },
    },
    "backend/node_modules/brace-expansion": { version: "5.1.6" },
  };
  assert.equal(findHeldBackOverrides(overrides, otherMajor).violations.length, 0);
  const sameMajor = {
    "node_modules/glob/node_modules/minimatch": {
      version: "9.0.9",
      dependencies: { "brace-expansion": "^2.2.0" },
    },
    "node_modules/glob/node_modules/brace-expansion": { version: "2.1.8" },
  };
  assert.equal(findHeldBackOverrides(overrides, sameMajor).violations.length, 1);
});

test("守門：非 optional peer 納入、optional peer 略過", () => {
  const overrides = { "@types/react": "19.2.14" };
  const required = {
    "frontend/node_modules/@types/react-dom": {
      version: "19.2.3",
      peerDependencies: { "@types/react": "^19.3.0" },
    },
    "node_modules/@types/react": { version: "19.2.14" },
  };
  assert.equal(findHeldBackOverrides(overrides, required).violations.length, 1);
  const optional = {
    "frontend/node_modules/@types/react-dom": {
      version: "19.2.3",
      peerDependencies: { "@types/react": "^19.3.0" },
      peerDependenciesMeta: { "@types/react": { optional: true } },
    },
    "node_modules/@types/react": { version: "19.2.14" },
  };
  assert.equal(findHeldBackOverrides(overrides, optional).violations.length, 0);
});

test("守門：link 節點略過、解析不到只警告、未知宣告寫法 throw", () => {
  const overrides = { foo: "1.0.0" };
  const linked = {
    "node_modules/bar": { version: "1.0.0", dependencies: { foo: "^2.0.0" } },
    "node_modules/foo": { version: "1.0.0", link: true },
  };
  assert.deepEqual(findHeldBackOverrides(overrides, linked), { violations: [], warnings: [] });
  const missing = {
    "node_modules/bar": { version: "1.0.0", dependencies: { foo: "^2.0.0" } },
  };
  const missingResult = findHeldBackOverrides(overrides, missing);
  assert.equal(missingResult.violations.length, 0);
  assert.equal(missingResult.warnings.length, 1);
  const unknown = {
    "node_modules/bar": { version: "1.0.0", dependencies: { foo: ">=2.0.0" } },
    "node_modules/foo": { version: "1.0.0" },
  };
  assert.throws(() => findHeldBackOverrides(overrides, unknown), /未支援/);
});

test("對照組：真實 lock 兩項 overrides 檢查皆 0 違規、0 警告", () => {
  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const lockfile = JSON.parse(
    readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")
  );
  assert.deepEqual(findOverrideViolations(packageJson.overrides, lockfile.packages), {
    violations: [],
    warnings: [],
  });
  assert.deepEqual(findHeldBackOverrides(packageJson.overrides, lockfile.packages), {
    violations: [],
    warnings: [],
  });
});

test("對照組：真實 lock 把 engine.io 改回 6.6.5 時剛好一筆違規", () => {
  const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const lockfile = JSON.parse(
    readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")
  );
  lockfile.packages["node_modules/engine.io"].version = "6.6.5";
  const { violations } = findOverrideViolations(packageJson.overrides, lockfile.packages);
  assert.deepEqual(
    violations.map((v) => v.path),
    ["node_modules/engine.io"]
  );
});
