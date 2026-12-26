import assert from "node:assert/strict";
import { test } from "node:test";

import {
  evaluatePerFileCoverage,
  isCheckableSourceFile,
  isTypeOnlyOrReExport,
  lineCoveragePercent,
  parseArgs,
} from "./check-per-file-coverage.mjs";

const entryFor = (lineHits) => ({
  statementMap: Object.fromEntries(
    Object.keys(lineHits).map((line, i) => [i, { start: { line: Number(line) } }])
  ),
  s: Object.fromEntries(Object.values(lineHits).map((hits, i) => [i, hits])),
});
const full = entryFor({ 1: 1, 2: 1, 3: 1, 4: 1, 5: 1 });

const evaluate = (overrides) =>
  evaluatePerFileCoverage({
    coverageByRelPath: new Map([["backend/src/ok.ts", full]]),
    diskFiles: ["backend/src/ok.ts"],
    readSource: () => "export const x = 1;",
    prefix: "backend/src",
    min: 80,
    baseline: {},
    ...overrides,
  });

test("新增零覆蓋檔案（磁碟有、coverage map 無）會擋下", () => {
  const { failures } = evaluate({
    diskFiles: ["backend/src/ok.ts", "backend/src/brand-new.ts"],
  });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].file, "backend/src/brand-new.ts");
  assert.equal(failures[0].percent, null);
});

test("純型別/純 re-export 檔不在 map 不誤殺；含可執行碼的 .types.ts 會擋", () => {
  const sources = {
    "backend/src/a.types.ts": "export interface Foo { a: number }\nexport type Bar = string;",
    "backend/src/index.ts": 'export { x } from "./x";\nexport * from "./y";',
    "backend/src/b.types.ts": "export const isFoo = (v: unknown) => v === 1;",
  };
  const { failures } = evaluate({
    diskFiles: ["backend/src/ok.ts", ...Object.keys(sources)],
    readSource: (f) => sources[f],
  });
  assert.deepEqual(
    failures.map((f) => f.file),
    ["backend/src/b.types.ts"]
  );
  assert.equal(isTypeOnlyOrReExport(""), true);
  assert.equal(isTypeOnlyOrReExport("export const x = 1;"), false);
});

test("低於 80% 擋下；基準內的既有低覆蓋檔放行、跌破基準擋下", () => {
  const low = entryFor({ 1: 1, 2: 0, 3: 0, 4: 0 }); // 25%
  const coverage = new Map([
    ["backend/src/ok.ts", full],
    ["backend/src/legacy.ts", low],
  ]);
  const disk = ["backend/src/ok.ts", "backend/src/legacy.ts"];
  assert.equal(evaluate({ coverageByRelPath: coverage, diskFiles: disk }).failures.length, 1);
  assert.equal(
    evaluate({
      coverageByRelPath: coverage,
      diskFiles: disk,
      baseline: { "backend/src/legacy.ts": 25 },
    }).failures.length,
    0
  );
  assert.equal(
    evaluate({
      coverageByRelPath: coverage,
      diskFiles: disk,
      baseline: { "backend/src/legacy.ts": 30 },
    }).failures.length,
    1
  );
});

test("coverage map 無此前綴檔案（路徑打錯）會紅，不假綠", () => {
  const { failures } = evaluate({ prefix: "backend/srcc" });
  assert.equal(failures.length, 1);
});

test("排除規則對齊 collectCoverageFrom", () => {
  assert.equal(isCheckableSourceFile("backend/src/scripts/x.ts", "backend/src"), false);
  assert.equal(isCheckableSourceFile("backend/src/types/x.ts", "backend/src"), false);
  assert.equal(isCheckableSourceFile("frontend/src/__mocks__/x.ts", "frontend/src"), false);
  assert.equal(isCheckableSourceFile("backend/src/__tests__/x.test.ts", "backend/src"), false);
  assert.equal(isCheckableSourceFile("backend/src/a.ts", "backend/src"), true);
});

test("lineCoveragePercent：同行多 statement 取最大 hits、無行 100%", () => {
  assert.equal(
    lineCoveragePercent({
      statementMap: { 0: { start: { line: 1 } }, 1: { start: { line: 1 } } },
      s: { 0: 0, 1: 3 },
    }),
    100
  );
  assert.equal(lineCoveragePercent({ statementMap: {}, s: {} }), 100);
});

test("parseArgs 驗證必填與 --min 範圍", () => {
  assert.throws(() => parseArgs([]), /必填/);
  assert.throws(
    () => parseArgs(["--coverage", "c.json", "--prefix", "backend/src", "--min", "101"]),
    /0-100/
  );
});

test("過期基準（檔案已刪/基準已達下限）會紅，別 prefix 的基準不誤殺", () => {
  const missing = evaluate({ baseline: { "backend/src/gone.ts": 0 } });
  assert.equal(missing.failures.length, 1);
  assert.match(missing.failures[0].reason, /已不存在/);

  const reached = evaluate({ baseline: { "backend/src/ok.ts": 80 } });
  assert.equal(reached.failures.length, 1);
  assert.match(reached.failures[0].reason, /已達下限/);

  const otherPrefix = evaluate({ baseline: { "frontend/src/gone.tsx": 0 } });
  assert.equal(otherPrefix.failures.length, 0);
});
