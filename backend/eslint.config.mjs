import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";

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
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/no-non-null-assertion": "warn",
      // 第 6 輪審查 DP：info/warn/error log 不得帶使用者識別碼明文（GDPR：刪帳清不到 log）。
      // 只記事件、降為 debug，或用 utils/log-hash 的 hashLogId() 包起來。
      // 第 6 輪審查 DT：一併禁止 displayName/userName/username（一般登入使用者的顯示名稱）。
      // 第 6 輪審查 EH：補 broadcasterId/streamerId（實況主也是使用者，原名單可用別名繞過）；
      // redactCacheKeyForLog() 內部已 HMAC，與 hashLogId() 同樣豁免。
      // 第 6 輪審查 ES：另比對 *DisplayName 字尾（broadcasterDisplayName 等 Twurple 欄位）。
      "no-restricted-syntax": [
        "error",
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
      ],
    },
  },
  {
    // 對測試檔案和 Seed 檔案放寬規則
    files: ["**/__tests__/**/*.ts", "prisma/seed.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  {
    ignores: ["dist/**", "node_modules/**", "coverage/**", "**/*.js", "prisma/migrations/**"],
  },
];
