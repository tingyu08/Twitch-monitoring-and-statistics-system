/**
 * 第 6 輪審查 WY：CI 不准有任何 skipped/todo test（防假綠）。
 *
 * pg/redis 整合測試靠 TEST_POSTGRES_URL / TEST_REDIS_URL 啟用，變數名在
 * ci.yml 打錯或 env 被刪，整批整合測試會靜默 skip 而 CI 全綠。與其在每個
 * 判斷點加 CI throw（suite failed to run 沒有 annotation），不如在 CI 的
 * Jest 掛這支 reporter：任何非 passed/failed 的測試（skip、todo、.only
 * 造成的略過）都讓 Jest 以非 0 結束。涵蓋未來新增的條件式 skip 檔案與
 * 誤提交的 it.skip / it.only。
 *
 * 只由 ci.yml 的 --reporters 掛載，本機 npm test 行為不變（本機無
 * PostgreSQL/Redis 時 pg/redis 測試照常 skip）。
 *
 * 用法（backend / frontend 的 Test step，cwd = 各 workspace）：
 *   --reporters=default --reporters=github-actions
 *   --reporters=../scripts/no-skipped-tests-reporter.cjs
 * 路徑以 Jest rootDir 為基準解析（各 workspace 根目錄）。
 */
class NoSkippedTestsReporter {
  onRunComplete(_contexts, results) {
    this.skipped = [];
    for (const suite of results.testResults) {
      for (const t of suite.testResults) {
        if (t.status !== "passed" && t.status !== "failed") {
          this.skipped.push(`${suite.testFilePath} :: ${t.fullName} (${t.status})`);
        }
      }
    }
    if (this.skipped.length > 0) {
      // Actions 每個 step 的 error annotation 有顯示上限，只印一條彙總，
      // 完整清單走純文字 log。annotation 內容需跳脫 % 與換行。
      const summary =
        `CI 有 ${this.skipped.length} 支 skipped/todo test，` +
        "請檢查 TEST_POSTGRES_URL / TEST_REDIS_URL 是否正確設定，" +
        "或移除誤提交的 skip/only";
      console.error(`::error title=CI 不准有 skipped tests::${summary.replace(/%/g, "%25")}`);
      for (const line of this.skipped) {
        console.error(`  SKIPPED ${line}`);
      }
    }
  }

  getLastError() {
    if (this.skipped && this.skipped.length > 0) {
      return new Error(
        `${this.skipped.length} skipped/todo test(s) in CI (see SKIPPED lines above)`
      );
    }
    return undefined;
  }
}

module.exports = NoSkippedTestsReporter;
