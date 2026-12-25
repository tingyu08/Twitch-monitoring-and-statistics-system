import nextCoreWebVitals from "eslint-config-next/core-web-vitals";

// 第 6 輪審查 WY：lint 範圍由 src 擴大到整個 frontend（e2e、scripts、
// playwright.config.ts、csp.js 與各 config 以前都沒被 lint）。package.json
// 的 --max-warnings=14 是 ratchet：既有 14 個 warning（img、location.assign、
// exhaustive-deps），超過就修新 warning、不要調高；修掉舊的同步調低。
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
];

export default eslintConfig;
