import nextCoreWebVitals from "eslint-config-next/core-web-vitals";

export default [
  ...nextCoreWebVitals,
  {
    ignores: ["public/sw.js", "public/workbox-*.js", "public/swe-worker-*.js"],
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
