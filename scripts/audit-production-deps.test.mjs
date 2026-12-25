import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  evaluateAudit,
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

test("未支援的 override 寫法直接 throw，不默默漏檢", () => {
  const packages = { "node_modules/foo": { version: "1.0.0" } };
  assert.throws(() => findOverrideViolations({ foo: "~1.0.0" }, packages), /未支援/);
  assert.throws(() => findOverrideViolations({ foo: "^0.2.0" }, packages), /未支援/);
  assert.throws(() => findOverrideViolations({ foo: { bar: "1.0.0" } }, packages), /未支援/);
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
