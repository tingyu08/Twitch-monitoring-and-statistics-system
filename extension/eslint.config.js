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
      // 複雜度與函式長度門檻，比照 backend VJ（QUA-6）
      // 同數值。量測時 extension 零超標，直接設 error 鎖住；不改
      // package.json 加 --max-warnings=0（該檔在 CI 後端變更偵測路徑內，
      // 只為加旗標會觸發後端重新部署）。
      complexity: ["error", 20],
      "max-lines-per-function": ["error", { max: 150, skipBlankLines: true, skipComments: true }],
      // 檔案行數門檻 1000，比照 backend
      // 不 skip 空行/註解（實體行數；量測時最大 background/index.ts
      // 946 行）。lint 無 --max-warnings=0，故比照 complexity 用 error。
      // 測試檔豁免（下方區塊）；超標請拆檔。
      "max-lines": ["error", { max: 1000 }],
    },
  },
  {
    // type-aware lint：recommended 不含 type-aware 規則，漏接的
    // promise 與 chrome.storage/message 的 any 流入都抓不到。
    // src 走 tsconfig.app.json，vite/manifest config 走
    // tsconfig.node.json（都在 tsconfig 內，不豁免）；
    // vitest.config.ts 不在任何 tsconfig，維持非 type-aware
    // （殘餘，該檔無 async/any 流入）。測試一併受管。
    // no-non-null-assertion 一併開，正式碼以守衛取代 !；
    // 測試碼豁免（下方區塊）。
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.app.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
    },
  },
  {
    files: ["vite.config.ts", "manifest.config.ts"],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.node.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
    },
  },
  {
    // 測試檔比照 backend 豁免複雜度/行數門檻
    files: ["**/__tests__/**/*.{ts,tsx}", "**/*.test.{ts,tsx}"],
    rules: {
      complexity: "off",
      "max-lines-per-function": "off",
      // 測試檔豁免檔案行數門檻（background.test.ts 1310 行）
      "max-lines": "off",
      // NUI 開啟後測試碼以 ! 表達「已斷言存在」，比照 backend
      // 測試豁免 non-null assertion；正式碼維持 error。
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
]);
