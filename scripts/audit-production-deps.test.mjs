import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluateAudit, validateAllowlist } from "./audit-production-deps.mjs";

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
