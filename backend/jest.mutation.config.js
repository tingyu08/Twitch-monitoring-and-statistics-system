/**
 * Mutation testing 專用 jest 設定。
 * 只跑 stryker.config.mjs mutate 範圍對應的測試檔：enableFindRelatedTests
 * 會拉進 openapi scan 等讀 repo 外檔案的測試，在 Stryker sandbox 內必炸。
 * 擴大 mutate 範圍時同步把對應測試檔加進 testMatch。
 */
const base = require("./jest.config.js");

module.exports = {
  ...base,
  testMatch: [
    "<rootDir>/src/utils/__tests__/crypto.utils.test.ts",
    "<rootDir>/src/utils/__tests__/iso-date.test.ts",
    "<rootDir>/src/utils/__tests__/channel-id.test.ts",
    "<rootDir>/src/utils/__tests__/request-values.test.ts",
    "<rootDir>/src/utils/__tests__/seed-guard.test.ts",
  ],
};
