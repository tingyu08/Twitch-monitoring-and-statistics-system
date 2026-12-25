import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";

// 第 6 輪審查 DP/DT/DU/ES：info/warn/error log 不得帶使用者識別碼明文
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
    // XH/XF 批次拆分 watch-time.service.ts 與 twurple-eventsub.service.ts、
    // XK 批次拆分 update-lifetime-stats.job.ts、XQ 批次拆分
    // follow-sync.service.ts 後實測合規，已移除；sync-user-follows.job.ts
    // 原唯一超標的 persistMaintenanceState 已由 WI 移至
    // summary-refresh-queue.service.ts 並拆分，XT 實測合規後補移除豁免
    // （XT 未拆函式），其餘 2 檔仍超標（逐檔實測共 4 處警告）。
    // 拆分修好後必須把該檔從清單移除，
    // 不可新增豁免；清單外的新程式碼一律受門檻約束。緊急情況可用單行
    // disable 註解（指定規則並寫理由），不得把檔案加進本清單。
    files: [
      "src/modules/streamer/revenue.service.ts",
      "src/services/twitch-chat.service.ts",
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
    // 第 6 輪審查 XJ：type-aware lint。parser/plugin 已由上方 base block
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
    },
  },
  {
    // XJ 平行批次避開檔案的既有違規（2026-12-25 盤點）：逐檔逐規則
    // 關閉、未違規的規則照開。合併各平行批次後必須逐檔修掉違規並
    // 移除本區塊（ratchet，不可新增檔案）：
    // twitch-chat.service.ts floating 7 + misused 2、
    // twitch-helix.service.ts misused 2、revenue.service.ts misused 1、
    // sync-user-follows.job.ts floating 2（cron stop/destroy，
    // 改用 utils/cron-task stopCronTask 即可）。
    files: ["src/services/twitch-chat.service.ts"],
    rules: {
      "@typescript-eslint/no-floating-promises": "off",
      "@typescript-eslint/no-misused-promises": "off",
    },
  },
  {
    files: ["src/services/twitch-helix.service.ts", "src/modules/streamer/revenue.service.ts"],
    rules: {
      "@typescript-eslint/no-misused-promises": "off",
    },
  },
  {
    files: ["src/jobs/sync-user-follows.job.ts"],
    rules: {
      "@typescript-eslint/no-floating-promises": "off",
    },
  },
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**", "**/*.js", "prisma/migrations/**"],
  },
];
