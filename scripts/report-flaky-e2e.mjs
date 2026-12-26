#!/usr/bin/env node
// 第 6 輪審查 AEB（rescore-2 #48）：CI retries 降為 1 後，flaky（第一次
// 失敗、重試通過）不能被重試藏起來。解析 Playwright json reporter 輸出，
// 把 status=flaky 的 test 印成 ::warning:: annotation 並寫入
// GITHUB_STEP_SUMMARY。檔案不存在或解析失敗時印警告而非當成「無 flaky」
// （假綠）；本 script 永遠 exit 0，紅綠由 playwright 本身決定。
// 用法：node scripts/report-flaky-e2e.mjs <results.json>
import { appendFileSync, readFileSync } from "node:fs";

export function collectFlaky(report) {
  const flaky = [];
  const walk = (suite, prefix) => {
    const title = suite.title ? [...prefix, suite.title] : prefix;
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        if (test.status === "flaky") {
          flaky.push({
            file: spec.file ?? "",
            title: [...title, spec.title].filter(Boolean).join(" › "),
            project: test.projectName ?? "",
          });
        }
      }
    }
    for (const child of suite.suites ?? []) walk(child, title);
  };
  for (const suite of report.suites ?? []) walk(suite, []);
  return flaky;
}

function main() {
  const path = process.argv[2];
  if (!path) {
    console.log("::warning title=Flaky 報告::未給 results.json 路徑，無法檢查 flaky");
    return;
  }
  let report;
  try {
    report = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.log(
      `::warning title=Flaky 報告::讀不到 ${path}（${error.message}），無法確認是否有 flaky`
    );
    return;
  }
  const flaky = collectFlaky(report);
  if (flaky.length === 0) {
    console.log("Flaky 檢查：無 flaky test");
    return;
  }
  for (const item of flaky) {
    console.log(
      `::warning title=Flaky e2e::${item.file} [${item.project}] ${item.title}（重試後通過，請修根因勿靠重試）`
    );
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `### Flaky e2e（${flaky.length}）`,
      "",
      ...flaky.map((item) => `- \`${item.file}\` [${item.project}] ${item.title}`),
      "",
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
