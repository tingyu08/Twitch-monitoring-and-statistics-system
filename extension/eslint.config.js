import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";
import { defineConfig, globalIgnores } from "eslint/config";

export default defineConfig([
  globalIgnores(["dist"]),
  {
    files: ["**/*.{ts,tsx}"],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    rules: {
      // 第 6 輪審查 ZV：複雜度與函式長度門檻，比照 backend VJ（QUA-6）
      // 同數值。量測時 extension 零超標，直接設 error 鎖住；不改
      // package.json 加 --max-warnings=0（該檔在 CI 後端變更偵測路徑內，
      // 只為加旗標會觸發後端重新部署）。
      complexity: ["error", 20],
      "max-lines-per-function": ["error", { max: 150, skipBlankLines: true, skipComments: true }],
      // AEM（rescore-2 #1 收尾）：檔案行數門檻 1000，比照 backend
      // 不 skip 空行/註解（實體行數；量測時最大 background/index.ts
      // 946 行）。lint 無 --max-warnings=0，故比照 complexity 用 error。
      // 測試檔豁免（下方區塊）；超標請拆檔。
      "max-lines": ["error", { max: 1000 }],
    },
  },
  {
    // ZV：測試檔比照 backend 豁免複雜度/行數門檻
    files: ["**/__tests__/**/*.{ts,tsx}", "**/*.test.{ts,tsx}"],
    rules: {
      complexity: "off",
      "max-lines-per-function": "off",
      // AEM：測試檔豁免檔案行數門檻（background.test.ts 1310 行）
      "max-lines": "off",
    },
  },
]);
