import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";

// DP/DT/DU/ES：info/warn/error log 不得帶使用者識別碼明文
// （GDPR：刪帳清不到 log）。只記事件、降為 debug，或用 utils/log-hash 的
// hashLogId() 包起來；displayName/userName/username、broadcasterId/
// streamerId 與 *DisplayName 字尾一併禁止（redactCacheKeyForLog 內部已
// HMAC，與 hashLogId 同樣豁免）。抽成常數：flat config 同名規則是整條
// 取代，任何覆寫本規則的例外區塊必須重列這組，否則會悄悄關掉個資防線。
const logPiiSelectors = [
  {
    selector:
      "CallExpression[callee.property.name=/^(info|warn|error)$/] " +
      ":matches(Identifier, PrivateIdentifier)" +
      "[name=/^(viewerId|userId|twitchUserId|viewerIds|userIds" +
      "|displayName|userName|username|broadcasterId|streamerId)$|DisplayName$/]" +
      ":not(CallExpression[callee.name=/^(hashLogId|redactCacheKeyForLog)$/] *)",
    message:
      "第 6 輪審查 DP/DT：info/warn/error log 不得帶 viewerId/userId/twitchUserId/" +
      "displayName/userName/username/broadcasterId/streamerId，" +
      "請移除、改用 logger.debug，或以 hashLogId() 包裝。",
  },
  {
    // 字串索引存取 row["viewerId"] 不是 Identifier，上面那條擋不到。
    // 注意 batch[index] 這種「變數名不在名單內」的索引存取 lint 無法判斷，靠 review。
    selector:
      "CallExpression[callee.property.name=/^(info|warn|error)$/] " +
      "MemberExpression[computed=true] > Literal.property" +
      "[value=/^(viewerId|userId|twitchUserId|viewerIds|userIds" +
      "|displayName|userName|username|broadcasterId|streamerId)$|DisplayName$/]" +
      ":not(CallExpression[callee.name=/^(hashLogId|redactCacheKeyForLog)$/] *)",
    message:
      "第 6 輪審查 DP/DT：info/warn/error log 不得帶 viewerId/userId/twitchUserId/" +
      "displayName/userName/username/broadcasterId/streamerId，" +
      "請移除、改用 logger.debug，或以 hashLogId() 包裝。",
  },
];

// modules 不得 import jobs 的 pattern。ZY 的預設禁止
// 區塊（另禁 db/prisma）因訊息涵蓋 routes/middlewares 而另寫一條，
// 兩處 group 必須一致，否則 flat config 同名取代會悄悄關掉 jobs 防線。
const modulesJobsImportPattern = {
  group: ["**/jobs/**"],
  message: "ARC-2：modules 不得 import jobs，請把共用邏輯下移到 services/utils。",
};

// JSON 錯誤回應必須帶 code（{ error, code,
// details? }，見 utils/error-response.ts）。純 { error } 請改 sendError，
// 限流 message 請用 rateLimitBody；需額外欄位的形狀（admin success
// envelope、health 探針）手寫時也要補 code。
const errorCodeSelectors = [
  {
    selector:
      "CallExpression[callee.property.name='json'] > ObjectExpression" +
      ":has(> Property[key.name='error'])" +
      ":not(:has(> Property[key.name='code']))",
    message:
      "第 6 輪審查 WX：錯誤回應 { error } 必須帶 code，請改用 sendError()，" +
      "或在手寫形狀補 code 欄位（見 utils/error-response.ts）。",
  },
  {
    selector:
      "Property[key.name='message'] > ObjectExpression" +
      ":has(> Property[key.name='error'])" +
      ":not(:has(> Property[key.name='code']))",
    message: "第 6 輪審查 WX：限流 message { error } 必須帶 code，請改用 rateLimitBody()。",
  },
];

export default [
  {
    files: ["**/*.ts"],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
      },
      globals: {
        console: "readonly",
        process: "readonly",
        __dirname: "readonly",
        __filename: "readonly",
        module: "readonly",
        require: "readonly",
        exports: "readonly",
        Buffer: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
      },
    },
    plugins: {
      "@typescript-eslint": tseslint,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      // 正式碼不准 any（測試檔在下方豁免）
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/no-non-null-assertion": "warn",
      // 複雜度與函式長度門檻。既有超標檔案列在
      // 下方豁免清單（修好就從清單移除）；新檔案/新函式必須合規，
      // 且 lint 以 --max-warnings=0 鎖住，新 warning 直接紅燈。
      complexity: ["warn", 20],
      "max-lines-per-function": ["warn", { max: 150, skipBlankLines: true, skipComments: true }],
      // 檔案行數門檻 1000。與函式門檻相反
      // 不 skip 空行/註解——門檻對應實體行數（量測時非測試最大 978 行
      // account-deletion.service.ts），註解也占維護成本，不讓靠註解
      // 灌水繞過。測試檔豁免（下方另開區塊；seed/test-helpers/scripts
      // 非測試、照管）。超標請拆檔；緊急豁免須用區塊 disable 並寫理由
      // （報錯在第 1001 行，檔頭 disable-next-line 擋不到）。
      "max-lines": ["warn", { max: 1000 }],
      "no-restricted-syntax": ["error", ...logPiiSelectors, ...errorCodeSelectors],
    },
  },
  {
    // 對測試檔案和 Seed 檔案放寬規則
    files: ["**/__tests__/**/*.ts", "prisma/seed.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      complexity: "off",
      "max-lines-per-function": "off",
    },
  },
  {
    // 測試檔豁免 max-lines（多支 >1000 行，拆測
    // 試檔收益低）；只含 __tests__，seed 不在此列、仍受 1000 行門檻。
    files: ["**/__tests__/**/*.ts"],
    rules: {
      "max-lines": "off",
    },
  },
  // VJ豁免清單已清空（2026-12-25 XR 拆分最後一檔
  // revenue.service.ts 後全數合規，豁免區塊整段移除）：complexity>20、
  // 函式>150 行或檔案>1000 行一律受門檻約束，不得新增豁免；
  // 緊急情況可用 disable 註解（指定規則並寫理由；max-lines 報錯在
  // 第 1001 行，須區塊 disable、檔頭 disable-next-line 無效）。
  // 鎖依賴方向。下層（utils/config/db/types/
  // constants）不准 import 上層；services 不准 import modules/jobs；
  // modules 不准 import jobs；jobs 不准 import modules。modules→services、
  // jobs→services 為允許方向。AEQ（#58）已清完既有 5 處跨層例外
  // （啟動編排移組合根、共用實作下移 services、處理器依賴注入），
  // 不得新增跨層 import 或逐行 disable 放行。
  // 測試檔豁免（mock 路徑與被測模組同層引用屬正常）。
  {
    files: [
      "src/utils/**/*.ts",
      "src/config/**/*.ts",
      "src/db/**/*.ts",
      "src/types/**/*.ts",
      "src/constants.ts",
    ],
    ignores: ["src/**/__tests__/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/modules/**", "**/services/**", "**/jobs/**"],
              message:
                "ARC-2：下層（utils/config/db/types/constants）不得 import modules/services/jobs。",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/services/**/*.ts"],
    ignores: ["src/**/__tests__/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/modules/**", "**/jobs/**"],
              message:
                "ARC-2：services 不得 import modules/jobs，請把共用邏輯下移到 utils 或 services。",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/modules/**/*.ts"],
    ignores: ["src/**/__tests__/**"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [modulesJobsImportPattern] }],
    },
  },
  {
    // HTTP 層只做 HTTP、不得直查 DB。ZT 先鎖
    // controller，ZY 擴為預設禁止：modules/routes/middlewares 內除
    // *.service.ts / *.repository.ts 與測試外，一律禁 import db/prisma
    // （新檔案型別如 *.helpers.ts 自動受管，不必逐一列名）。db/prisma
    // 直查已清完（viewer-privacy 由 ZX、health 由 AAC、auth.middleware
    // 的 checkLogoutTokenVersion 由 AAI 抽 service），不得新增逐行
    // disable 放行直查。同名規則
    // 整條取代，必須重列 jobs pattern；src/routes 與 middlewares
    // 原本無此規則，本區塊一併新增 jobs 禁令（現況零違規）。
    // 已知限制：擋不到動態 import()，靠 review。
    files: ["src/modules/**/*.ts", "src/routes/**/*.ts", "src/middlewares/**/*.ts"],
    ignores: ["src/**/__tests__/**", "src/**/*.service.ts", "src/**/*.repository.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/jobs/**"],
              message:
                "ARC-2：modules/routes/middlewares 不得 import jobs，請把共用邏輯下移到 services/utils。",
            },
            {
              group: ["**/db/prisma"],
              message:
                "ZT/ZY：HTTP 層（controller/routes/middleware）不得直查 DB，請把查詢移入 service（頻道存在檢查用 services/channel-lookup.service）。",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["src/jobs/**/*.ts"],
    ignores: ["src/**/__tests__/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/modules/**"],
              message: "ARC-2：jobs 不得 import modules，請把共用邏輯下移到 services/utils。",
            },
          ],
        },
      ],
    },
  },
  {
    // type-aware lint。parser/plugin 已由上方 base block
    // 直接註冊（backend 有 @typescript-eslint devDeps，不另加相依），
    // 這裡只補 parserOptions 與規則。tsconfig.json 排除測試檔，
    // projectService 涵蓋不到測試/scripts/seed；tsconfig.test.json 是
    // 其超集（include src+scripts+seed+test-helpers、exclude 空、strict
    // 等選項相同），單一 project 全包，避免雙 program 重載 src 型別。
    // unhandledRejection 只記錄不關機（shutdown.ts），漏接 promise 只留
    // log，故 floating/misused 一律 error：被呼叫者內部已處理錯誤才加
    // void，真漏接補 catch/await。prisma.config.ts 不在任何 tsconfig，
    // 維持非 type-aware（殘餘，該檔目前無 async）。
    files: ["src/**/*.ts", "scripts/**/*.ts", "prisma/seed.ts", "test-helpers/**/*.ts"],
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.test.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      // no-unsafe-* 五條全開：axios/fetch 回應、req.body/cookies、
      // JSON.parse、redis 回傳的 any 流入須以 zod 驗證或 unknown 窄化，
      // 不得新增 disable 或 as any 蒙混。已知盲區：any as T 斷言五條
      // 都不報，現存 redis-client.cache 的 redisGetJson<T>/
      // redisGetJsonRaw<T> 泛型斷言（快取內容為自家寫入，呼叫端宣告
      // 型別）屬殘餘，新增外部輸入斷言須改 unknown 窄化。
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
    },
  },
  {
    // 測試檔豁免 no-unsafe-*（量測 4955 處：assignment 771、
    // member-access 2675、call 1098、return 173、argument 238，皆為
    // jest mock 的 any 流入；比照 no-explicit-any 測試豁免，正式碼
    // 零豁免、seed 照管）。本區塊必須在 type-aware 區塊之後，否則
    // 後者同名規則整條取代會悄悄取消豁免。
    files: ["src/**/__tests__/**/*.ts"],
    rules: {
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
    },
  },
  // XJ type-aware ratchet 已清空（2026-12-25 XV/XZ/XY 修復最後四檔，
  // 豁免區塊整段移除）：floating/misused 全檔一律 error，不得新增豁免。
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**", "**/*.js", "prisma/migrations/**"],
  },
];
