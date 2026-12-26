/**
 * Mutation testing 設定（第 6 輪審查 AEN，rescore-2 #43）。
 *
 * 範圍先鎖兩個關鍵純模組（token 加解密、統計日期邊界），只跑各自的
 * 測試檔；擴大範圍前先確認單模組分數與耗時。執行：
 *   cd tools/mutation && npm ci
 *   cd backend && ../tools/mutation/node_modules/.bin/stryker run
 * CI：.github/workflows/quality-extras.yml（每週排程 + 相關檔變更 push
 * + 手動），不擋一般 PR 的 ci.yml。thresholds.break=70，AEN 本機實測 73.51
 *（crypto 64.21 / iso-date 89.29，2026-12-26），分數提升後同步調高、不要調低求綠。
 *
 * @type {import('@stryker-mutator/api/core').PartialStrykerOptions}
 */
export default {
  packageManager: "npm",
  testRunner: "jest",
  jest: {
    projectType: "custom",
    configFile: "jest.mutation.config.js",
    enableFindRelatedTests: false,
  },
  mutate: ["src/utils/crypto.utils.ts", "src/utils/iso-date.ts"],
  reporters: ["clear-text", "progress", "html"],
  htmlReporter: { fileName: "reports/mutation/mutation.html" },
  thresholds: { high: 90, low: 80, break: 70 },
  concurrency: 2,
  timeoutMS: 60000,
  // jest 測試經 babel-jest 轉 CJS，不需 --experimental-vm-modules；
  // TZ 對齊 backend test script，避免日期邊界測試受本機時區影響。
  env: { TZ: "UTC" },
};
