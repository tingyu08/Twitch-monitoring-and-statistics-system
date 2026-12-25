import nextCoreWebVitals from "eslint-config-next/core-web-vitals";

// 第 6 輪審查 WY：lint 範圍由 src 擴大到整個 frontend（e2e、scripts、
// playwright.config.ts、csp.js 與各 config 以前都沒被 lint）。
// 第 6 輪審查 XD：既有 14 個 warning 全數修掉，ratchet --max-warnings=0，
// 新 warning 直接紅、不要調高。

// 第 6 輪審查 XN（XI 殘餘）：錯誤回應統一 { error, code } 的 lint 守門，
// 比照後端 WX 的 no-restricted-syntax selector，但前端形狀更多樣
// （logout 三元運算子、dashboard ERROR_BY_STATUS 對照表、httpClient 合成
// Response），分兩層（下方區塊，server 層須在 src 層之後整條取代）：
// 1. src 全域只守回應建構點（.json() 與 new (Next)Response() 的後代物件），
//    不守裸 JSON.stringify——src 內多數是請求 body／localStorage，守了
//    會誤擋；合成回應必經 new Response，仍抓得到。全 src 寬守門會誤擋
//    合法的 UI state（如 useChartData 回傳 { error }、AuthContext 的
//    shorthand error），故不採。
// 2. server 層（route handler、app/api、lib/server、proxy）寬守門：任何
//    含 error 無 code 的物件字面量都報錯，涵蓋變數組裝與對照表；不限
//    error 值型別（XI 前 dashboard catch 的 error 是巢狀三元、限制字串
//    字面量會漏），只排除 console.* 引數的 log 物件。另加一條：
//    .json(物件或三元, { status: 400 以上字面量或含之三元 }) 卻完全沒有
//    error/code 欄位也報錯（XI 前 logout 502 只回 { message } 的形狀）；
//    第一引數限物件／三元，避免誤擋 json(body, { status: 502 })。
// 引號 key（{ "error": ... }）與一般 key 同等對待（CI 未跑 format:check，
// 不能靠 Prettier 去引號）；{ ...base, error } 即使 base 帶 code 也報錯，
// 請明寫 code。測試檔豁免：mock 上游壞 body { error } 無 code 是測
// fallback 的合理情境（dashboard route 測試即如此），e2e 同理不在範圍。
// 殘餘（lint 管不到，勿假設已守）：computed key、code: undefined、
// 變數 status 配 { message }、src 層先組變數再傳入 .json()、
// new NextResponse(字串) 純文字回應、原樣轉送上游 body 的執行期形狀。
const errorCodeProp = (name) =>
  `Property[computed=false]:matches([key.name='${name}'], [key.value='${name}'])`;
const missingErrorCode = `:has(> ${errorCodeProp("error")}):not(:has(> ${errorCodeProp("code")}))`;
const errorCodeMessage =
  "第 6 輪審查 XN：錯誤回應 { error } 必須帶 code（SCREAMING_SNAKE，" +
  "如 BAD_REQUEST/UNAUTHORIZED/INTERNAL_ERROR/BAD_GATEWAY），見 XI 統一格式。";
const errorCodeTestFiles = ["**/__tests__/**", "**/*.test.{ts,tsx}"];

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
  {
    // XN 第 1 層：src 全域回應建構點（見上方說明）。後代選擇子（空格）
    // 而非直接子節點，logout 式三元與 JSON.stringify 包裝才抓得到。
    files: ["src/**/*.{ts,tsx}"],
    ignores: errorCodeTestFiles,
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: `CallExpression[callee.property.name='json'] ObjectExpression${missingErrorCode}`,
          message: errorCodeMessage,
        },
        {
          selector:
            "NewExpression[callee.name=/^(Next)?Response$/] " +
            `ObjectExpression${missingErrorCode}`,
          message: errorCodeMessage,
        },
      ],
    },
  },
  {
    // XN 第 2 層：server 層寬守門（見上方說明）。flat config 同名規則
    // 整條取代，故須放在第 1 層之後；第一條已涵蓋第 1 層兩條。
    files: [
      "src/**/route.{ts,tsx}",
      "src/app/api/**/*.{ts,tsx}",
      "src/lib/server/**/*.{ts,tsx}",
      "src/proxy.ts",
    ],
    ignores: errorCodeTestFiles,
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            `ObjectExpression${missingErrorCode}` +
            ":not(CallExpression[callee.object.name='console'] *)",
          message: errorCodeMessage,
        },
        {
          selector:
            "CallExpression[callee.property.name='json']" +
            "[arguments.0.type=/^(Object|Conditional)Expression$/]" +
            ":has(Property[key.name='status'] Literal[value>=400])" +
            ":not(:has(Property[computed=false]" +
            ":matches([key.name=/^(error|code)$/], [key.value=/^(error|code)$/])))",
          message:
            "第 6 輪審查 XN：錯誤 status 的 JSON 回應必須是 { error, code }，" +
            "不可只回 { message }（見 XI 統一格式）。",
        },
      ],
    },
  },
];

export default eslintConfig;
