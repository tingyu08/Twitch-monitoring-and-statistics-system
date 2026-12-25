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
    },
  },
  {
    // ZV：測試檔比照 backend 豁免複雜度/行數門檻
    files: ["**/__tests__/**/*.{ts,tsx}", "**/*.test.{ts,tsx}"],
    rules: {
      complexity: "off",
      "max-lines-per-function": "off",
    },
  },
]);
