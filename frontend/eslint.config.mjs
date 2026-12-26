import nextCoreWebVitals from "eslint-config-next/core-web-vitals";

// lint 範圍由 src 擴大到整個 frontend（e2e、scripts、
// playwright.config.ts、csp.js 與各 config 以前都沒被 lint）。
// 既有 14 個 warning 全數修掉，ratchet --max-warnings=0，
// 新 warning 直接紅、不要調高。

// 錯誤回應統一 { error, code } 的 lint 守門，
// 比照後端 no-restricted-syntax selector，但前端形狀更多樣
// （logout 三元運算子、dashboard ERROR_BY_STATUS 對照表、httpClient 合成
// Response），分兩層（下方區塊，server 層須在 src 層之後整條取代）：
// 1. src 全域只守回應建構點（.json() 與 new (Next)Response() 的後代物件），
//    不守裸 JSON.stringify——src 內多數是請求 body／localStorage，守了
//    會誤擋；合成回應必經 new Response，仍抓得到。全 src 寬守門會誤擋
//    合法的 UI state（如 useChartData 回傳 { error }、AuthContext 的
//    shorthand error），故不採。
// 2. server 層（route handler、app/api、lib/server、proxy）寬守門：任何
//    含 error 無 code 的物件字面量都報錯，涵蓋變數組裝與對照表；不限
//    error 值型別（dashboard catch 的 error 是巢狀三元、限制字串
//    字面量會漏），只排除 console.* 引數的 log 物件。另加一條：
//    .json(物件或三元, { status: 400 以上字面量或含之三元 }) 卻完全沒有
//    error/code 欄位也報錯（logout 502 只回 { message } 的形狀）；
//    第一引數限物件／三元，避免誤擋 json(body, { status: 502 })。
// 引號 key（{ "error": ... }）與一般 key 同等對待（不靠 Prettier
// format:check 去引號，lint 在未格式化時也要守得住）；{ ...base, error } 即使 base 帶 code 也報錯，
// 請明寫 code。測試檔豁免：mock 上游壞 body { error } 無 code 是測
// fallback 的合理情境（dashboard route 測試即如此），e2e 同理不在範圍。
// 殘餘（lint 管不到，勿假設已守）：computed key、code: undefined、
// 變數 status 配 { message }、src 層先組變數再傳入 .json()、
// new NextResponse(字串) 純文字回應、原樣轉送上游 body 的執行期形狀。
// 型別化 helper lib/server/error-response.ts
// 的 errorResponse(status, code, message)——code 限登記表字面量或經
// parseUpstreamErrorCode 驗證的品牌型別，computed key/code:undefined/
// 變數 status 配 {message} 在型別層就擋下。第 3 層守門：server 層禁止
// .json()/new (Next)Response() 直接帶 error 欄位物件，強制走 helper
// （helper 本身豁免第 3 層、仍受第 2 層守）。httpClient 合成 Response
// 在 client bundle 不能 import next/server，不遷移、維持第 1 層守門。
// 仍管不到：computed key 手寫、new NextResponse(字串) 純文字、
// 原樣轉送上游 body 的執行期形狀。
const errorCodeProp = (name) =>
  `Property[computed=false]:matches([key.name='${name}'], [key.value='${name}'])`;
const missingErrorCode = `:has(> ${errorCodeProp("error")}):not(:has(> ${errorCodeProp("code")}))`;
const errorCodeMessage =
  "錯誤回應 { error } 必須帶 code（SCREAMING_SNAKE，" +
  "如 BAD_REQUEST/UNAUTHORIZED/INTERNAL_ERROR/BAD_GATEWAY），見統一格式。";
const errorCodeTestFiles = ["**/__tests__/**", "**/*.test.{ts,tsx}"];
// 第 2 層 server 寬守門（helper 豁免第 3 層時仍套這組，見下方區塊）
const serverErrorCodeSelectors = [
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
      "錯誤 status 的 JSON 回應必須是 { error, code }，" + "不可只回 { message }（見統一格式）。",
  },
];
// 第 3 層：server 層錯誤回應一律走 errorResponse() 型別化 helper。
// 主規則看 status：.json() 的 init status 只能是 <400 字面量——錯誤
// status（字面量 >=400）與變數/三元 status 都擋，涵蓋 殘餘的
// 「變數 status 配 { message }」與「先組 body 變數再傳入」。
// 輔助規則看 body 最上層 error 欄位：抓忘了寫 status、回 200 的錯誤
// 物件；只看最上層（直接子節點），成功回應內嵌 { failures: [{ error }] }
// 這類部分失敗形狀不誤擋。new (Next)Response 則看後代（server 層的
// 合成回應多半是 JSON.stringify({ error, code }) 包裝）。
// 仍守不到：init 用變數/spread 傳入、computed key、三元 body 配
// <400 字面量 status、new NextResponse(字串) 純文字、原樣轉送上游 body。
const errorHelperMessage =
  "server 層錯誤回應請改用 lib/server/error-response.ts 的 " +
  "errorResponse(status, code, message)，不要手寫錯誤回應。";
const statusProp =
  "Property[computed=false]:matches([key.name='status'], [key.value='status'])" +
  ":matches([value.type!='Literal'], [value.value>=400])";
const errorHelperSelectors = [
  {
    // 注意 esquery 的 :has(> A > B) 兩層子節點鏈不生效（實測），
    // 改以直接子節點 ObjectExpression 為錨再 :has 其 status 欄位；
    // body 本身帶 status 欄位（如健康檢查 { status: "ok" }）因值是
    // 字串字面量不命中，帶變數/>=400 數值的 status 資料欄位會誤擋，
    // 屆時改欄位名或走 helper，不要關規則。
    selector:
      "CallExpression[callee.property.name='json']" + ` > ObjectExpression:has(> ${statusProp})`,
    message: errorHelperMessage,
  },
  {
    selector:
      "CallExpression[callee.property.name='json']" +
      ` > ObjectExpression:has(> ${errorCodeProp("error")})`,
    message: errorHelperMessage,
  },
  {
    selector:
      "NewExpression[callee.name=/^(Next)?Response$/]" +
      ` ObjectExpression:has(> ${errorCodeProp("error")})`,
    message: errorHelperMessage,
  },
];

// NO_STORE Cache-Control 副本守門。值統一在
// lib/server/cache-control.ts，src 內不得再抄字面量。selector 用「同一字串
// 同時含 private 與 no-store」雙條件：抓少空格/換順序/大小寫/template
// literal 變體，又不誤擋刻意不同值（單獨 no-store、public, max-age=…、
// private, max-age=60）與 fetch 的 cache: "no-store" 選項；註解非 AST
// 節點不誤擋。字串拼接/join() 守不到，列殘餘。範圍含 src 全域（不只
// server 層）：同層 helper（如 app/auth/error/navigation.ts 先例）不在
// server glob 內，只守 server 層會有破口。next.config.mjs/csp.js 不守：
// next.config 無法 import TS util，真需要時比照 rewrites 互相註明同步。
// cache-control.ts 本身以單行 eslint-disable 豁免（同檔再抄一份仍被抓，
// 且 selector 失效時 unused directive 會讓 lint 紅）。測試檔沿用既有
// ignores：斷言保留字面量鎖 wire 值。
const cacheControlMessage =
  "NO_STORE Cache-Control 請 import lib/server/cache-control.ts 的 " +
  "NO_STORE_CACHE_CONTROL，不要再抄一份字面量。";
// next/dynamic 一律要寫 loading fallback（可為
// () => null，fixed overlay/dialog 類明寫鎖意圖），避免 chunk 到達前
// 容器高度 0 的 CLS、也防日後新增 dynamic 漏寫。兩條：完全沒給
// options、給了 options 但無 loading 欄位（:has(> A > B) 兩層鏈
// 不生效，改以 options 物件為錨）。守不到：dynamic 改名 import、
// options 用 spread/computed key 組裝（後者無 loading 欄位仍會紅，
// 屬刻意要求明寫）、引號 key "loading"（會誤紅，改無引號即可）。
const dynamicLoadingMessage =
  "next/dynamic 必須寫 loading fallback（高度對齊" +
  "圖表首次 render 避免 CLS；fixed overlay/dialog 類明寫 () => null）。";
const dynamicLoadingSelectors = [
  {
    selector: "CallExpression[callee.name='dynamic'][arguments.length=1]",
    message: dynamicLoadingMessage,
  },
  {
    selector:
      "CallExpression[callee.name='dynamic'] > ObjectExpression" +
      ":not(:has(> Property[key.name='loading']))",
    message: dynamicLoadingMessage,
  },
];
const cacheControlSelectors = [
  { selector: "Literal[value=/private/i][value=/no-store/i]", message: cacheControlMessage },
  {
    selector: "TemplateElement[value.raw=/private/i][value.raw=/no-store/i]",
    message: cacheControlMessage,
  },
];

// 凍結上限表：[檔案, complexity 上限, 行數上限]，目前已清空
// （0 檔 0 處，全部降回基準 20 / 150）。保留空表與展開點：
// 之後若再有超標，先拆分降回基準，不得新增列放寬。
// 路徑含 [locale]/[channelId] 必須跳脫，否則 glob 當字元類別比對不到。
const frozenComplexityCaps = [].map(([file, complexityCap, linesCap]) => ({
  files: [file],
  rules: {
    ...(complexityCap !== undefined ? { complexity: ["warn", complexityCap] } : {}),
    ...(linesCap !== undefined
      ? {
          "max-lines-per-function": [
            "warn",
            { max: linesCap, skipBlankLines: true, skipComments: true },
          ],
        }
      : {}),
  },
}));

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
      // 複雜度與函式長度門檻，比照 backend
      // 同數值。凍結上限表已清空（下方空表），不得新增列放寬；
      // 超標請拆分降回基準。新檔案/新函式必須合規，
      // lint 已 --max-warnings=0，新 warning 直接紅燈。
      complexity: ["warn", 20],
      "max-lines-per-function": ["warn", { max: 150, skipBlankLines: true, skipComments: true }],
      // 檔案行數門檻 1000，比照 backend。
      // 不 skip 空行/註解（實體行數；量測時非測試非產生物最大 712 行
      // lib/api/viewer.ts）。測試檔與產生物豁免（下方區塊）；e2e spec
      // 與 scripts/config 非產生物、照管。超標請拆檔；緊急豁免須區塊
      // disable 並寫理由（報錯在第 1001 行）。
      "max-lines": ["warn", { max: 1000 }],
    },
  },
  {
    // 正式碼不准 any。plugin 由 eslint-config-next
    // 只註冊在 ts/tsx 檔案上，規則區塊也須限縮同範圍，否則 eslint 直接報錯。
    files: ["**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    // 測試檔比照 backend：no-explicit-any 一律 error，
    // 既有違規檔在下方凍結清單（只減不增）。
    files: ["**/__tests__/**/*.{ts,tsx}", "**/*.test.{ts,tsx}"],
    rules: {
      // 測試檔比照 backend 豁免複雜度/行數門檻
      complexity: "off",
      "max-lines-per-function": "off",
      // 測試檔豁免檔案行數門檻（多支 >1000 行）
      "max-lines": "off",
    },
  },
  {
    // 測試 any 凍結清單（只減不增）：修好一檔就移除，
    // 新測試檔不得加入清單。
    files: [
      "src/app/\\[locale\\]/dashboard/streamer/__tests__/StreamerDashboardPage.test.tsx",
      "src/app/\\[locale\\]/dashboard/viewer/\\[channelId\\]/__tests__/page.test.tsx",
      "src/app/\\[locale\\]/dashboard/viewer/__tests__/ViewerDashboardPage.test.tsx",
      "src/features/auth/__tests__/AuthContext.test.tsx",
      "src/features/streamer-dashboard/__tests__/StreamSummaryCards.test.tsx",
      "src/features/viewer-dashboard/components/__tests__/FootprintDashboard.test.tsx",
      "src/lib/api/__tests__/performance.test.ts",
    ],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    // 產生物豁免檔案行數門檻。openapi-types.ts
    // 由 openapi-typescript 自 docs/technical/api/openapi.yaml 產生
    // （4765 行，npm run generate:api-types），改規格不改檔案；
    // 只關 max-lines，其餘規則照管。
    files: ["src/lib/api/openapi-types.ts"],
    rules: {
      "max-lines": "off",
    },
  },
  {
    // type-aware lint。parser 與 @typescript-eslint plugin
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
      // noUncheckedIndexedAccess 開啟後，正式碼
      // 不可用 ! 繞過 undefined 檢查（守衛或 ?? 預設）；測試檔以 !
      // 斷言已驗證的 fixture 形狀，下方區塊豁免。
      "@typescript-eslint/no-non-null-assertion": "error",
    },
  },
  {
    // 測試 fixture 已以 expect 驗證形狀，索引 ! 可接受（同 extension）。
    files: ["src/**/__tests__/**/*.{ts,tsx}", "src/**/*.test.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  {
    // e2e 漏 await expect 會假綠，同樣 type-aware。e2e 不在主
    // tsconfig（獨立 tsconfig.e2e.json），projectService 只認
    // tsconfig.json，這裡改指 project。
    files: [
      "e2e/**/*.ts",
      "e2e-fullstack/**/*.ts",
      "playwright.config.ts",
      "playwright.fullstack.config.ts",
    ],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.e2e.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // e2e spec 的 test.describe 回呼本來就長，只關行數；
      // complexity 照管（量測時 e2e 無 complexity 超標）。
      "max-lines-per-function": "off",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": [
        "error",
        { checksVoidReturn: { attributes: false } },
      ],
    },
  },
  {
    // 第 1 層：src 全域回應建構點（見上方說明）。後代選擇子（空格）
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
        // src 全域 NO_STORE 副本守門（見上方說明）
        ...cacheControlSelectors,
        // dynamic loading fallback 守門（見上方說明）
        ...dynamicLoadingSelectors,
      ],
    },
  },
  {
    // 第 2 層 + 第 3 層：server 層寬守門（見上方說明）。flat config
    // 同名規則整條取代，故須放在第 1 層之後；第 2 層第一條已涵蓋第 1 層。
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
        ...serverErrorCodeSelectors,
        ...errorHelperSelectors,
        ...cacheControlSelectors,
        ...dynamicLoadingSelectors,
      ],
    },
  },
  {
    // errorResponse helper 本身是唯一可手寫 { error, code } 的地方，
    // 豁免第 3 層、保留第 2 層（flat config 後者整條取代，須放最後）。
    // 整條取代也須帶上 cacheControlSelectors，否則實際寫入
    // Cache-Control 的這個檔反而沒守到。
    files: ["src/lib/server/error-response.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...serverErrorCodeSelectors, ...cacheControlSelectors],
    },
  },
  // 凍結上限表展開（須在基準區塊之後；與測試/e2e 豁免區塊無重疊檔案）
  ...frozenComplexityCaps,
];

export default eslintConfig;
