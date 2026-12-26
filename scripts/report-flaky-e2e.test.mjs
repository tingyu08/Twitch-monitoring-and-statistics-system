// 第 6 輪審查 AEB：flaky 解析的單元測試（audit job 以 node --test 跑，
// 比照 audit-production-deps.test.mjs）。Playwright json reporter 的
// flaky 標記在 suites[].specs[].tests[].status === "flaky"，suites 可巢狀。
import assert from "node:assert/strict";
import test from "node:test";

import { collectFlaky } from "./report-flaky-e2e.mjs";

test("collects flaky tests from nested suites only", () => {
  const report = {
    suites: [
      {
        title: "auth.spec.ts",
        specs: [
          {
            title: "passes",
            file: "auth.spec.ts",
            tests: [{ projectName: "chromium", status: "expected" }],
          },
        ],
        suites: [
          {
            title: "Authentication Flow",
            specs: [
              {
                title: "sometimes fails",
                file: "auth.spec.ts",
                tests: [{ projectName: "firefox", status: "flaky" }],
              },
              {
                title: "hard fails",
                file: "auth.spec.ts",
                tests: [{ projectName: "firefox", status: "unexpected" }],
              },
            ],
          },
        ],
      },
    ],
    stats: { flaky: 1 },
  };
  assert.deepEqual(collectFlaky(report), [
    {
      file: "auth.spec.ts",
      title: "auth.spec.ts › Authentication Flow › sometimes fails",
      project: "firefox",
    },
  ]);
});

test("empty or missing suites yield no flaky", () => {
  assert.deepEqual(collectFlaky({}), []);
  assert.deepEqual(collectFlaky({ suites: [] }), []);
});
