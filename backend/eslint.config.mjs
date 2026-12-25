import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";

// 第 6 輪審查 DP/DT/DU/ES：info/warn/error log 不得帶使用者識別碼明文
// （GDPR：刪帳清不到 log）。只記事件、降為 debug，或用 utils/log-hash 的
// hashLogId() 包起來；displayName/userName/username、broadcasterId/
// streamerId 與 *DisplayName 字尾一併禁止（redactCacheKeyForLog 內部已
// HMAC，與 hashLogId 同樣豁免）。抽成常數：flat config 同名規則是整條
// 取代，WX 的 monitoring 例外區塊必須重列這組，否則會悄悄關掉個資防線。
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
    // 第 6 輪審查 DU：字串索引存取 row["viewerId"] 不是 Identifier，上面那條擋不到。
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

// 第 6 輪審查 WX（ERR-3）：JSON 錯誤回應必須帶 code（{ error, code,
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
    message:
      "第 6 輪審查 WX：限流 message { error } 必須帶 code，請改用 rateLimitBody()。",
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
      // 第 6 輪審查 VJ（TYP-3）：正式碼不准 any（測試檔在下方豁免）
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/no-non-null-assertion": "warn",
      // 第 6 輪審查 VJ（QUA-6）：複雜度與函式長度門檻。既有超標檔案列在
      // 下方豁免清單（修好就從清單移除）；新檔案/新函式必須合規，
      // 且 lint 以 --max-warnings=0 鎖住（WT 起），新 warning 直接紅燈。
      complexity: ["warn", 20],
      "max-lines-per-function": ["warn", { max: 150, skipBlankLines: true, skipComments: true }],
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
    // 第 6 輪審查 VJ（QUA-6）：complexity>20 或函式>150 行的既有檔案豁免清單
    // （2026-12-25 量測共 25 檔 44 處；WO 批次 account-deletion.service.ts、
    // extension.controller.ts、revenue.controller.ts 拆分後實測合規，已移除；
    // WT 批次逐檔實測 update-live-status.job.ts（WP 拆分後）合規，已移除，
    // 其餘 21 檔共 34 處仍超標；WZ 批次拆分 viewer-message-stats.controller.ts、
    // viewer-message-stats.service.ts、viewer.controller.ts、
    // distributed-coordinator.ts、twitch-token-revocation.ts 後實測合規，
    // 已移除，其餘 16 檔共 29 處仍超標；XA 批次拆分 auth.controller.ts、
    // auth.routes.ts、auth.service.ts、chat-listener-manager.ts、
    // lifetime-stats-aggregator.service.ts 後實測合規，已移除，
    // 其餘 11 檔仍超標（XA 逐檔以 --rule 覆寫實測共 26 處警告）；
    // XC 批次拆分 cache-manager.ts、sync-videos.job.ts、
    // stream-status.job.ts、viewer.service.ts 後實測合規，
    // 已移除，其餘 7 檔仍超標（XC 逐檔以 --rule 覆寫實測共 15 處警告）；
    // XH 批次拆分 watch-time.service.ts（WN 後實測 2 處）後實測合規，
    // 已移除，其餘 6 檔仍超標（XH 逐檔以 --rule 覆寫實測共 14 處警告）。
    // 拆分修好後必須把該檔從清單移除，
    // 不可新增豁免；清單外的新程式碼一律受門檻約束。緊急情況可用單行
    // disable 註解（指定規則並寫理由），不得把檔案加進本清單。
    files: [
      "src/jobs/sync-user-follows.job.ts",
      "src/jobs/update-lifetime-stats.job.ts",
      "src/modules/streamer/revenue.service.ts",
      "src/services/follow-sync.service.ts",
      "src/services/twitch-chat.service.ts",
      "src/services/twurple-eventsub.service.ts",
    ],
    rules: {
      complexity: "off",
      "max-lines-per-function": "off",
    },
  },
  // 第 6 輪審查 VQ（ARC-2）：鎖依賴方向。下層（utils/config/db/types/
  // constants）不准 import 上層；services 不准 import modules/jobs；
  // modules 不准 import jobs；jobs 不准 import modules。modules→services、
  // jobs→services 為允許方向。既有 6 處啟動/觸發編排例外在 import 處
  // 以 eslint-disable-next-line 逐行標明理由，不得新增未標明的跨層 import。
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
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/jobs/**"],
              message: "ARC-2：modules 不得 import jobs，請把共用邏輯下移到 services/utils。",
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
    // 第 6 輪審查 WX：monitoring.routes 為平行批次檔案，其 403 { error }
    // 尚未補 code，先只套 DP 個資 selector；合併後補 code 並移除本區塊。
    files: ["src/routes/monitoring.routes.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...logPiiSelectors],
    },
  },
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**", "**/*.js", "prisma/migrations/**"],
  },
];
