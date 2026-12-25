import nextCoreWebVitals from "eslint-config-next/core-web-vitals";

// 第 6 輪審查 WY：lint 範圍由 src 擴大到整個 frontend（e2e、scripts、
// playwright.config.ts、csp.js 與各 config 以前都沒被 lint）。
// 第 6 輪審查 XD：既有 14 個 warning 全數修掉，ratchet --max-warnings=0，
// 新 warning 直接紅、不要調高。
const eslintConfig = [
  ...nextCoreWebVitals,
  {
    ignores: [
      "public/sw.js",
      "public/workbox-*.js",
      "public/swe-worker-*.js",
      "coverage/**",
      "playwright-report/**",
      "test-results/**",
      ".next/**",
    ],
  },
  {
    files: ["**/*.{ts,tsx,js,jsx}"],
    rules: {
      "@next/next/no-html-link-for-pages": "off",
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/preserve-manual-memoization": "off",
    },
  },
  {
    // 第 6 輪審查 VJ（TYP-3）：正式碼不准 any。plugin 由 eslint-config-next
    // 只註冊在 ts/tsx 檔案上，規則區塊也須限縮同範圍，否則 eslint 直接報錯。
    files: ["**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    // 測試 mock 慣用 any，與後端一致豁免（flat config 後者覆蓋前者，須放最後）
    files: ["**/__tests__/**/*.{ts,tsx}", "**/*.test.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    // 第 6 輪審查 XD：type-aware lint。parser 與 @typescript-eslint plugin
    // 已由 eslint-config-next 註冊在 ts/tsx（同 no-explicit-any 上方區塊，
    // 不另宣告 typescript-eslint 相依、不重註冊 plugin 避免版本分岔撞名），
    // 這裡只補 projectService 與規則。漏接 promise 在前端是靜默失敗
    // （錯誤只進 console），一律 error；被呼叫者內部已處理錯誤才加 void，
    // 否則呼叫端 catch。misused-promises 關 attributes：async onClick 是
    // React 慣用法，開了只會逼出一堆 void wrapper；其餘位置（條件式、
    // spread、return）照查。
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": [
        "error",
        { checksVoidReturn: { attributes: false } },
      ],
    },
  },
  {
    // XD：e2e 漏 await expect 會假綠，同樣 type-aware。e2e 不在主
    // tsconfig（WY 獨立 tsconfig.e2e.json），projectService 只認
    // tsconfig.json，這裡改指 project。
    files: ["e2e/**/*.ts", "playwright.config.ts"],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.e2e.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": [
        "error",
        { checksVoidReturn: { attributes: false } },
      ],
    },
  },
];

export default eslintConfig;
