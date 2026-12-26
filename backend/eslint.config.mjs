import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";

// info/warn/error log 不得帶使用者識別碼明文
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
      "info/warn/error log 不得帶 viewerId/userId/twitchUserId/" +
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
      "info/warn/error log 不得帶 viewerId/userId/twitchUserId/" +
      "displayName/userName/username/broadcasterId/streamerId，" +
      "請移除、改用 logger.debug，或以 hashLogId() 包裝。",
  },
];

// modules 不得 import jobs 的 pattern。預設禁止
// 區塊（另禁 db/prisma）因訊息涵蓋 routes/middlewares 而另寫一條，
// 兩處 group 必須一致，否則 flat config 同名取代會悄悄關掉 jobs 防線。
const modulesJobsImportPattern = {
  group: ["**/jobs/**"],
  message: "modules 不得 import jobs，請把共用邏輯下移到 services/utils。",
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
      "錯誤回應 { error } 必須帶 code，請改用 sendError()，" +
      "或在手寫形狀補 code 欄位（見 utils/error-response.ts）。",
  },
  {
    selector:
      "Property[key.name='message'] > ObjectExpression" +
      ":has(> Property[key.name='error'])" +
      ":not(:has(> Property[key.name='code']))",
    message: "限流 message { error } 必須帶 code，請改用 rateLimitBody()。",
  },
];

// raw SQL 列型別不得手寫物件形狀：純投影用 Pick<Model, ...>、
// 聚合/轉型列用 zod schema 驗證（見 src/db/raw-rows.ts）。
const rawRowSelectors = [
  {
    selector:
      "CallExpression[callee.property.name='$queryRaw'] > TSTypeParameterInstantiation TSTypeLiteral",
    message:
      "raw SQL 列型別不得手寫物件形狀，請用 Pick<Model, ...> 或 zod schema 驗證（src/db/raw-rows.ts）。",
  },
  {
    // tagged template 寫法 $queryRaw<Array<{...}>>`...` 同樣禁止
    selector:
      "TaggedTemplateExpression[tag.property.name='$queryRaw'] > TSTypeParameterInstantiation TSTypeLiteral",
    message:
      "raw SQL 列型別不得手寫物件形狀，請用 Pick<Model, ...> 或 zod schema 驗證（src/db/raw-rows.ts）。",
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
      "no-restricted-syntax": [
        "error",
        ...logPiiSelectors,
        ...errorCodeSelectors,
        ...rawRowSelectors,
      ],
    },
  },
  {
    // 對測試檔案和 Seed 檔案放寬規則
    files: ["**/__tests__/**/*.ts", "prisma/seed.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      complexity: "off",
      "max-lines-per-function": "off",
    },
  },
  {
    // 測試 any 凍結清單（只減不增）：下列檔案仍有手寫 any，
    // 其餘測試檔 no-explicit-any 一律 error（上方 base 規則）。
    // 修好一檔就從清單移除；新測試檔不得加入清單，
    // mock 型別用 test-helpers/private-access 的 mockedFn/fake/mockReq/mockRes。
    files: [
      "src/__tests__/integration/follows-sync.mocked-deps.test.ts",
      "src/__tests__/shutdown.test.ts",
      "src/config/__tests__/env.test.ts",
      "src/db/__tests__/slow-query-logger.test.ts",
      "src/jobs/__tests__/sync-user-follows.job.test.ts",
      "src/jobs/__tests__/sync-videos.job.test.ts",
      "src/jobs/__tests__/update-lifetime-stats.job.test.ts",
      "src/middlewares/__tests__/cache-control.middleware.test.ts",
      "src/middlewares/__tests__/validate.middleware.test.ts",
      "src/modules/admin/__tests__/health.routes.test.ts",
      "src/modules/auth/__tests__/auth.middleware.test.ts",
      "src/modules/streamer/__tests__/revenue.controller.test.ts",
      "src/modules/streamer/__tests__/revenue.service.test.ts",
      "src/modules/streamer/__tests__/streamer.routes.mocked-service.test.ts",
      "src/modules/viewer/__tests__/dashboard-layout.controller.test.ts",
      "src/modules/viewer/__tests__/dashboard-layout.test.ts",
      "src/modules/viewer/__tests__/viewer-lifetime-stats.test.ts",
      "src/modules/viewer/__tests__/viewer-message-stats.controller.test.ts",
      "src/modules/viewer/__tests__/viewer-privacy-full.test.ts",
      "src/modules/viewer/__tests__/viewer-privacy.test.ts",
      "src/modules/viewer/__tests__/viewer.controller.test.ts",
      "src/modules/viewer/__tests__/viewer.routes.wiring.test.ts",
      "src/modules/viewer/__tests__/viewer.service.test.ts",
      "src/services/__tests__/account-deletion.service.test.ts",
      "src/services/__tests__/badge.service.test.ts",
      "src/services/__tests__/chat-listener-manager.test.ts",
      "src/services/__tests__/data-export.service.test.ts",
      "src/services/__tests__/distributed-coordinator.test.ts",
      "src/services/__tests__/privacy-consent.service.test.ts",
      "src/services/__tests__/token-validation.service.test.ts",
      "src/services/__tests__/twitch-chat.service.test.ts",
      "src/services/__tests__/twitch-helix.service.test.ts",
      "src/services/__tests__/twurple-auth.service.test.ts",
      "src/services/__tests__/twurple-eventsub.channel-update.test.ts",
      "src/services/__tests__/twurple-eventsub.service.test.ts",
      "src/services/__tests__/unified-twitch.service.test.ts",
      "src/services/__tests__/viewer-message.repository.config.test.ts",
      "src/services/__tests__/viewer-message.repository.test.ts",
      "src/services/__tests__/websocket.gateway.initialize.test.ts",
      "src/services/__tests__/websocket.gateway.test.ts",
      "src/utils/__tests__/memory-monitor.test.ts",
      "src/utils/__tests__/memory-queue.test.ts",
      "src/utils/__tests__/performance-monitor.test.ts",
      "src/utils/__tests__/redis-client.test.ts",
    ],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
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
  // 豁免清單已清空（2026-12-25 拆分最後一檔
  // revenue.service.ts 後全數合規，豁免區塊整段移除）：complexity>20、
  // 函式>150 行或檔案>1000 行一律受門檻約束，不得新增豁免；
  // 緊急情況可用 disable 註解（指定規則並寫理由；max-lines 報錯在
  // 第 1001 行，須區塊 disable、檔頭 disable-next-line 無效）。
  // 鎖依賴方向。下層（utils/config/db/types/
  // constants）不准 import 上層；services 不准 import modules/jobs；
  // modules 不准 import jobs；jobs 不准 import modules。modules→services、
  // jobs→services 為允許方向。已清完既有 5 處跨層例外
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
              message: "下層（utils/config/db/types/constants）不得 import modules/services/jobs。",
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
              message: "services 不得 import modules/jobs，請把共用邏輯下移到 utils 或 services。",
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
    // HTTP 層只做 HTTP、不得直查 DB。modules/routes/middlewares 內除
    // *.service.ts / *.repository.ts 與測試外，一律禁 import db/prisma
    // （新檔案型別如 *.helpers.ts 自動受管，不必逐一列名）。db/prisma
    // 直查已清完（viewer-privacy、health、auth.middleware 的
    // checkLogoutTokenVersion 都已抽 service），不得新增逐行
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
                "modules/routes/middlewares 不得 import jobs，請把共用邏輯下移到 services/utils。",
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
              message: "jobs 不得 import modules，請把共用邏輯下移到 services/utils。",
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
      // 都不報，新增外部輸入斷言須改 unknown 窄化（快取讀回已改
      // zod schema 驗證，不再靠泛型斷言）。
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
    },
  },
  {
    // 既有測試檔凍結豁免 no-unsafe-*（量測 4955 處：assignment 771、
    // member-access 2675、call 1098、return 173、argument 238，皆為
    // jest mock 的 any 流入；正式碼零豁免、seed 照管）。
    // 本區塊必須在 type-aware 區塊之後，否則後者同名規則整條取代
    // 會悄悄取消豁免。
    // 凍結清單（只減不增）：量測當下既有測試檔全列，
    // 新測試檔不在清單內、五條 no-unsafe-* 一律 error。
    // 修好一檔（jest.Mock 改 mockedFn 型別化）就從清單移除。
    files: [
      "src/__tests__/app.error-handler.test.ts",
      "src/__tests__/env-example-coverage.test.ts",
      "src/__tests__/error-code-lint.test.ts",
      "src/__tests__/integration/follows-sync.mocked-deps.test.ts",
      "src/__tests__/integration/http-db.pg.test.ts",
      "src/__tests__/integration/jobs.mocked-deps.test.ts",
      "src/__tests__/integration/monitoring.mocked-deps.test.ts",
      "src/__tests__/integration/security.test.ts",
      "src/__tests__/log-pii-lint.test.ts",
      "src/__tests__/openapi-auth-viewer-schema.test.ts",
      "src/__tests__/openapi-error-contract.test.ts",
      "src/__tests__/openapi-error-real-app.test.ts",
      "src/__tests__/openapi-internal-error-real-app.test.ts",
      "src/__tests__/openapi-internal-error-scan.test.ts",
      "src/__tests__/openapi-response-schema.test.ts",
      "src/__tests__/openapi-routes.test.ts",
      "src/__tests__/openapi-streamer-schema.test.ts",
      "src/__tests__/openapi-success-coverage.test.ts",
      "src/__tests__/openapi-unauthorized-scan.test.ts",
      "src/__tests__/server.test.ts",
      "src/__tests__/shutdown.test.ts",
      "src/__tests__/workers.test.ts",
      "src/config/__tests__/env-schema.test.ts",
      "src/config/__tests__/env.test.ts",
      "src/db/__tests__/db-context.test.ts",
      "src/db/__tests__/pool-config.test.ts",
      "src/db/__tests__/pool-timeout.pg.test.ts",
      "src/db/__tests__/prisma.test.ts",
      "src/db/__tests__/query-label.test.ts",
      "src/db/__tests__/query-metrics.test.ts",
      "src/db/__tests__/routed-pool.test.ts",
      "src/db/__tests__/slow-query-logger.test.ts",
      "src/jobs/__tests__/aggregate-daily-messages.job.test.ts",
      "src/jobs/__tests__/aggregate-daily-messages.pg.test.ts",
      "src/jobs/__tests__/auto-join-live-channels.job.test.ts",
      "src/jobs/__tests__/channel-stats-sync.job.test.ts",
      "src/jobs/__tests__/channel-stats-sync.pg.test.ts",
      "src/jobs/__tests__/cleanup-extension-heartbeat-dedup.job.test.ts",
      "src/jobs/__tests__/cleanup-extension-heartbeat-dedup.pg.test.ts",
      "src/jobs/__tests__/data-retention.job.test.ts",
      "src/jobs/__tests__/data-retention.pg.test.ts",
      "src/jobs/__tests__/jobs-index.test.ts",
      "src/jobs/__tests__/query-plan-perf.pg.test.ts",
      "src/jobs/__tests__/stream-metric-retention.pg.test.ts",
      "src/jobs/__tests__/stream-status-wiring.test.ts",
      "src/jobs/__tests__/stream-status.job.test.ts",
      "src/jobs/__tests__/sync-subscriptions.job.test.ts",
      "src/jobs/__tests__/sync-user-follows.job.test.ts",
      "src/jobs/__tests__/sync-user-follows.summary-refresh.test.ts",
      "src/jobs/__tests__/sync-user-follows.summary-write-failure.test.ts",
      "src/jobs/__tests__/sync-videos.job.test.ts",
      "src/jobs/__tests__/update-lifetime-stats.job.test.ts",
      "src/jobs/__tests__/update-lifetime-stats.pg.test.ts",
      "src/jobs/__tests__/update-live-status-repository-bisect.test.ts",
      "src/jobs/__tests__/update-live-status-wiring.test.ts",
      "src/jobs/__tests__/update-live-status.first-run.test.ts",
      "src/jobs/__tests__/update-live-status.job.test.ts",
      "src/jobs/__tests__/update-live-status.observation-gap.test.ts",
      "src/jobs/__tests__/update-live-status.offline-restart.test.ts",
      "src/jobs/__tests__/update-live-status.pg.test.ts",
      "src/jobs/__tests__/update-live-status.stuck.test.ts",
      "src/jobs/__tests__/validate-tokens.job.test.ts",
      "src/jobs/__tests__/watch-time-reconciliation.job.test.ts",
      "src/jobs/__tests__/watch-time-reconciliation.pg.test.ts",
      "src/middlewares/__tests__/cache-control.middleware.test.ts",
      "src/middlewares/__tests__/csrf.middleware.test.ts",
      "src/middlewares/__tests__/request-id.middleware.test.ts",
      "src/middlewares/__tests__/validate.middleware.test.ts",
      "src/modules/admin/__tests__/health.routes.auth.test.ts",
      "src/modules/admin/__tests__/health.routes.test.ts",
      "src/modules/admin/__tests__/performance.routes.test.ts",
      "src/modules/admin/__tests__/token-management.routes.test.ts",
      "src/modules/admin/__tests__/token-management.strict.test.ts",
      "src/modules/auth/__tests__/auth-channel-upsert.pg.test.ts",
      "src/modules/auth/__tests__/auth-rate-limit.test.ts",
      "src/modules/auth/__tests__/auth.controller.test.ts",
      "src/modules/auth/__tests__/auth.middleware.test.ts",
      "src/modules/auth/__tests__/auth.routes.mocked-db.test.ts",
      "src/modules/auth/__tests__/auth.routes.test.ts",
      "src/modules/auth/__tests__/auth.service.test.ts",
      "src/modules/auth/__tests__/logout.service.test.ts",
      "src/modules/extension/__tests__/extension-heartbeat.pg.test.ts",
      "src/modules/extension/__tests__/extension.app-mount.test.ts",
      "src/modules/extension/__tests__/extension.controller.aggregate.test.ts",
      "src/modules/extension/__tests__/extension.controller.flush.test.ts",
      "src/modules/extension/__tests__/extension.controller.stage-e.test.ts",
      "src/modules/extension/__tests__/extension.controller.test.ts",
      "src/modules/extension/__tests__/extension.middleware.test.ts",
      "src/modules/extension/__tests__/extension.routes.test.ts",
      "src/modules/extension/__tests__/extension.schema.test.ts",
      "src/modules/extension/__tests__/heartbeat-ingest-wal.test.ts",
      "src/modules/extension/__tests__/heartbeat-ingest-wiring.test.ts",
      "src/modules/streamer/__tests__/revenue-export.service.test.ts",
      "src/modules/streamer/__tests__/revenue-facade.test.ts",
      "src/modules/streamer/__tests__/revenue-stats.pg.test.ts",
      "src/modules/streamer/__tests__/revenue.controller.test.ts",
      "src/modules/streamer/__tests__/revenue.routes.test.ts",
      "src/modules/streamer/__tests__/revenue.service.test.ts",
      "src/modules/streamer/__tests__/revenue.service.timeout.test.ts",
      "src/modules/streamer/__tests__/stream-hourly-session.contract.test.ts",
      "src/modules/streamer/__tests__/streamer-facade.test.ts",
      "src/modules/streamer/__tests__/streamer-heatmap.pg.test.ts",
      "src/modules/streamer/__tests__/streamer-settings.controller.test.ts",
      "src/modules/streamer/__tests__/streamer-settings.routes.test.ts",
      "src/modules/streamer/__tests__/streamer-settings.schema.test.ts",
      "src/modules/streamer/__tests__/streamer-settings.service.test.ts",
      "src/modules/streamer/__tests__/streamer-stats.controller.test.ts",
      "src/modules/streamer/__tests__/streamer.controller.test.ts",
      "src/modules/streamer/__tests__/streamer.middleware.test.ts",
      "src/modules/streamer/__tests__/streamer.routes.mocked-service.test.ts",
      "src/modules/streamer/__tests__/streamer.routes.public-auth.test.ts",
      "src/modules/streamer/__tests__/streamer.routes.test.ts",
      "src/modules/streamer/__tests__/streamer.service.test.ts",
      "src/modules/streamer/__tests__/subscription-sync.pg.test.ts",
      "src/modules/streamer/__tests__/subscription-sync.service.test.ts",
      "src/modules/streamer/__tests__/template.service.test.ts",
      "src/modules/viewer/__tests__/dashboard-layout.controller.test.ts",
      "src/modules/viewer/__tests__/dashboard-layout.service.test.ts",
      "src/modules/viewer/__tests__/dashboard-layout.test.ts",
      "src/modules/viewer/__tests__/viewer-lifetime-stats.controller.test.ts",
      "src/modules/viewer/__tests__/viewer-lifetime-stats.service.test.ts",
      "src/modules/viewer/__tests__/viewer-lifetime-stats.test.ts",
      "src/modules/viewer/__tests__/viewer-message-stats.controller.test.ts",
      "src/modules/viewer/__tests__/viewer-message-stats.controller.unit.test.ts",
      "src/modules/viewer/__tests__/viewer-message-stats.service.test.ts",
      "src/modules/viewer/__tests__/viewer-privacy-full.test.ts",
      "src/modules/viewer/__tests__/viewer-privacy.service.test.ts",
      "src/modules/viewer/__tests__/viewer-privacy.test.ts",
      "src/modules/viewer/__tests__/viewer-summary-privacy.pg.test.ts",
      "src/modules/viewer/__tests__/viewer-summary-raw.pg.test.ts",
      "src/modules/viewer/__tests__/viewer.controller.test.ts",
      "src/modules/viewer/__tests__/viewer.routes.listen-channels.test.ts",
      "src/modules/viewer/__tests__/viewer.routes.test.ts",
      "src/modules/viewer/__tests__/viewer.routes.wiring.test.ts",
      "src/modules/viewer/__tests__/viewer.schema.test.ts",
      "src/modules/viewer/__tests__/viewer.service.test.ts",
      "src/routes/__tests__/client-error.routes.test.ts",
      "src/routes/__tests__/csp-report.routes.test.ts",
      "src/routes/__tests__/eventsub.routes.test.ts",
      "src/scripts/__tests__/recompute-lifetime-stats.test.ts",
      "src/scripts/__tests__/reencrypt-tokens.test.ts",
      "src/services/__tests__/account-deletion.pg.test.ts",
      "src/services/__tests__/account-deletion.service.test.ts",
      "src/services/__tests__/alerting.service.test.ts",
      "src/services/__tests__/badge.service.test.ts",
      "src/services/__tests__/channel-lookup.service.test.ts",
      "src/services/__tests__/chat-listener-manager.test.ts",
      "src/services/__tests__/data-export.pg.test.ts",
      "src/services/__tests__/data-export.service.test.ts",
      "src/services/__tests__/distributed-coordinator.test.ts",
      "src/services/__tests__/follow-sync.pg.test.ts",
      "src/services/__tests__/follow-sync.service.test.ts",
      "src/services/__tests__/lifetime-stats-aggregator.service.test.ts",
      "src/services/__tests__/lifetime-watchtime.pg.test.ts",
      "src/services/__tests__/message-clear.pg.test.ts",
      "src/services/__tests__/privacy-consent.service.test.ts",
      "src/services/__tests__/refresh-token-family.pg.test.ts",
      "src/services/__tests__/refresh-token-family.service.test.ts",
      "src/services/__tests__/retention-cleanup.service.test.ts",
      "src/services/__tests__/stream-session-avg.test.ts",
      "src/services/__tests__/stream-session.pg.test.ts",
      "src/services/__tests__/stream-session.service.test.ts",
      "src/services/__tests__/summary-refresh-queue.service.test.ts",
      "src/services/__tests__/token-persistence.test.ts",
      "src/services/__tests__/token-refresh.test.ts",
      "src/services/__tests__/token-validation.service.test.ts",
      "src/services/__tests__/twitch-chat.service.test.ts",
      "src/services/__tests__/twitch-helix.service.test.ts",
      "src/services/__tests__/twitch-token-picker.test.ts",
      "src/services/__tests__/twitch-token-revocation.test.ts",
      "src/services/__tests__/twitch-video.pg.test.ts",
      "src/services/__tests__/twitch-video.service.test.ts",
      "src/services/__tests__/twurple-auth.service.test.ts",
      "src/services/__tests__/twurple-eventsub.channel-update.test.ts",
      "src/services/__tests__/twurple-eventsub.job-mode.test.ts",
      "src/services/__tests__/twurple-eventsub.offline.test.ts",
      "src/services/__tests__/twurple-eventsub.service.test.ts",
      "src/services/__tests__/twurple-private-contract.test.ts",
      "src/services/__tests__/unified-twitch.service.test.ts",
      "src/services/__tests__/viewer-auth-snapshot.service.test.ts",
      "src/services/__tests__/viewer-auth-snapshot.timeout.test.ts",
      "src/services/__tests__/viewer-live-snapshot.test.ts",
      "src/services/__tests__/viewer-message-flush.pg.test.ts",
      "src/services/__tests__/viewer-message.repository.config.test.ts",
      "src/services/__tests__/viewer-message.repository.test.ts",
      "src/services/__tests__/watch-time-eligibility.pg.test.ts",
      "src/services/__tests__/watch-time-recalc-queue.pg.test.ts",
      "src/services/__tests__/watch-time.service.test.ts",
      "src/services/__tests__/websocket.gateway.auth.test.ts",
      "src/services/__tests__/websocket.gateway.initialize.test.ts",
      "src/services/__tests__/websocket.gateway.test.ts",
      "src/types/__tests__/db-check-constraints.pg.test.ts",
      "src/types/__tests__/db-values.test.ts",
      "src/types/__tests__/heartbeat-contract.test.ts",
      "src/types/__tests__/socket-events-contract.test.ts",
      "src/utils/__tests__/bounded-parallel.test.ts",
      "src/utils/__tests__/bullmq-error-logger.test.ts",
      "src/utils/__tests__/cache-manager.test.ts",
      "src/utils/__tests__/cron-task.test.ts",
      "src/utils/__tests__/crypto.utils.test.ts",
      "src/utils/__tests__/data-export-queue.test.ts",
      "src/utils/__tests__/db-errors.test.ts",
      "src/utils/__tests__/db-retry.test.ts",
      "src/utils/__tests__/error-response.test.ts",
      "src/utils/__tests__/errors.test.ts",
      "src/utils/__tests__/esm-import.test.ts",
      "src/utils/__tests__/image-host-warn.test.ts",
      "src/utils/__tests__/iso-date.test.ts",
      "src/utils/__tests__/job-circuit-breaker.test.ts",
      "src/utils/__tests__/job-status.test.ts",
      "src/utils/__tests__/job-write-guard.test.ts",
      "src/utils/__tests__/jwt.utils.test.ts",
      "src/utils/__tests__/log-hash.test.ts",
      "src/utils/__tests__/logger.test.ts",
      "src/utils/__tests__/memory-monitor.test.ts",
      "src/utils/__tests__/memory-queue.test.ts",
      "src/utils/__tests__/memory-thresholds.test.ts",
      "src/utils/__tests__/message-parser.test.ts",
      "src/utils/__tests__/migration-guard.test.ts",
      "src/utils/__tests__/p-limit-shim.test.ts",
      "src/utils/__tests__/performance-monitor.test.ts",
      "src/utils/__tests__/rate-limit-store.test.ts",
      "src/utils/__tests__/rate-limit-store.throttle.test.ts",
      "src/utils/__tests__/redis-client-wiring.test.ts",
      "src/utils/__tests__/redis-client.redis.test.ts",
      "src/utils/__tests__/redis-client.test.ts",
      "src/utils/__tests__/request-values.test.ts",
      "src/utils/__tests__/revenue-sync-queue.test.ts",
      "src/utils/__tests__/seed-guard.test.ts",
      "src/utils/__tests__/throttled-warn.test.ts",
      "src/utils/__tests__/timeout.utils.test.ts",
      "src/utils/__tests__/twitch-oauth.client.test.ts",
      "src/utils/__tests__/viewer-eligibility.test.ts",
      "src/utils/__tests__/viewer-write-lock.test.ts",
    ],
    rules: {
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
    },
  },
  // type-aware ratchet 已清空（2026-12-25 修復最後四檔，
  // 豁免區塊整段移除）：floating/misused 全檔一律 error，不得新增豁免。
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**", "**/*.js", "prisma/migrations/**"],
  },
];
