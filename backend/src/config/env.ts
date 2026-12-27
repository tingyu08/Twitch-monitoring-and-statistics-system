import dotenv from "dotenv";
import path from "path";
import { readEnv, validateEnv } from "./env-schema";
const backendEnvPath = path.resolve(__dirname, "..", "..", ".env");
const rootEnvPath = path.resolve(__dirname, "..", "..", "..", ".env");

// backend 與根目錄 .env 都載入；dotenv 不覆寫已設的變數，
// 同一變數以先載入的 backend 為準，process.env 原有值最優先。
dotenv.config({ path: backendEnvPath });
dotenv.config({ path: rootEnvPath });

// 必須在 dotenv 載入後才判斷環境：NODE_ENV 只寫在 .env 時，
// 先算會讓 production 的金鑰守衛全跳過，但後讀 NODE_ENV 的程式
// 仍當 production，佔位 secret 照樣能啟動。
const isProduction = process.env.NODE_ENV === "production";
const isTest = process.env.NODE_ENV === "test";

// dotenv 載入後驗證已集中宣告的變數
// （config/env-schema.ts）。嚴格欄位非法直接 throw 聚合訊息、
// 寬鬆欄位非法退預設並警告，避免 NaN/打錯字悄悄改變行為。
for (const warning of validateEnv()) {
  console.warn(warning);
}

// NODE_ENV 刻意不進 env-schema（framework 變數，staging 等值今天
// 合法、視為非 production），但打錯字（如 "prodution"）會悄悄關掉
// production 防護，只警告不擋啟動。
{
  const nodeEnv = process.env.NODE_ENV;
  // 空字串也警告：dotenv 視為已設而不覆寫，.env 的 production
  // 會被空值擋下，防護靜默全關。
  if (nodeEnv !== undefined && !["development", "production", "test"].includes(nodeEnv)) {
    console.warn(
      "[backend/env] NODE_ENV 不是 development/production/test，將視為非 production 環境。"
    );
  }
}

// VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS 由 crypto.utils 直讀（格式錯誤
// 只當未設定、刻意不影響現行金鑰），不進 env-schema 以免防退化測試要求
// readEnv 呼叫端；在此補格式警告，避免舊密文解密失敗才發現設錯。
// 只警告不 throw，行為與 crypto.utils 一致；不印原始值。
{
  const previousKey = process.env.VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS;
  if (previousKey && Buffer.from(previousKey, "base64").length !== 32) {
    console.warn(
      "[backend/env] VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS 格式無效（須為 32 bytes base64），" +
        "將被視為未設定，舊金鑰密文無法解密。"
    );
  }
}

// 輔助函數：獲取必要的環境變數（生產環境強制，開發環境可選）
function getRequiredEnv(key: string, defaultValue?: string): string {
  const value = process.env[key];

  // 測試環境：使用預設值
  if (isTest && defaultValue !== undefined) {
    return value || defaultValue;
  }

  // 生產環境：必須提供
  if (isProduction && !value) {
    throw new Error(
      `[backend/env] Missing required environment variable: ${key} (production mode)`
    );
  }

  // 開發環境：使用預設值但發出警告
  if (!value && defaultValue !== undefined) {
    return defaultValue;
  }

  return value || "";
}

// TWITCH_CLIENT_* 已收進 env-schema，統一 readEnv 讀法
// （空/純空白視同未設）；production 必填 throw、其餘回 "" 語意不變。
function getRequiredTwitchEnv(key: "TWITCH_CLIENT_ID" | "TWITCH_CLIENT_SECRET"): string {
  const value = readEnv(key);
  if (isProduction && !value) {
    throw new Error(
      `[backend/env] Missing required environment variable: ${key} (production mode)`
    );
  }
  return value ?? "";
}

// 輔助函數：解析逗號分隔的清單（去除空白與空項目）
function parseCommaSeparatedList(value: string | undefined): string[] {
  if (!value) {
    return [];
  }

  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

// FRONTEND_URL 統一正規化成 origin（去尾斜線/路徑），
// CORS（app.ts、WebSocket gateway）與 OAuth redirect 共用，避免尾斜線
// 時 polling CORS 比對不到、redirect 變成雙斜線。格式錯誤直接在啟動時 throw。
const frontendUrl = getRequiredEnv("FRONTEND_URL", "http://localhost:3000");
const frontendOrigin = new URL(frontendUrl).origin;

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: readEnv("PORT"), // 集中驗證（空字串視同未設、非法啟動即 throw）
  twitchClientId: getRequiredTwitchEnv("TWITCH_CLIENT_ID"),
  twitchClientSecret: getRequiredTwitchEnv("TWITCH_CLIENT_SECRET"),
  // 預設值修正為實際 callback 路徑。暫不改 production
  // 必填：VPS .env 是否有設此變數未確認，改必填可能讓部署直接起不來；
  // 先修正預設並列入 VPS 確認事項。
  twitchRedirectUri:
    process.env.TWITCH_REDIRECT_URI ?? "http://localhost:3000/auth/twitch/callback",
  twitchViewerRedirectUri:
    process.env.TWITCH_VIEWER_REDIRECT_URI ?? "http://localhost:4000/auth/viewer/callback",
  jwtSecret: getRequiredEnv("APP_JWT_SECRET"),
  // production 時 FRONTEND_URL 必填。getRequiredEnv 的
  // production 檢查在 defaultValue fallback 之前，所以 production 缺失仍會
  // throw，不再退回 localhost。它同時被 app.ts CORS、auth.controller.ts
  // OAuth redirect 使用，一處修正蓋掉兩處。
  frontendUrl,
  frontendOrigin,
  viewerTokenEncryptionKey: getRequiredEnv("VIEWER_TOKEN_ENCRYPTION_KEY"),
  // 允許使用 admin 路由的 Twitch user ID 白名單（ADMIN_TWITCH_USER_IDS，逗號分隔）。
  // 以 getter 在每次讀取時解析，讓 requireAdmin 於請求時取得最新設定。
  // 清單為空時 admin 路由拒絕所有人（fail closed）。
  get adminTwitchUserIds(): string[] {
    return parseCommaSeparatedList(process.env.ADMIN_TWITCH_USER_IDS);
  },
};

// 生產環境嚴格驗證已由 getRequiredEnv() 處理
// 如果到達這裡，表示所有必要的環境變數都已設定

// 開發/測試環境的警告
if (!isProduction && !isTest) {
  if (!env.twitchClientId || !env.twitchClientSecret) {
    console.warn(
      "[backend/env] TWITCH_CLIENT_ID 或 TWITCH_CLIENT_SECRET 尚未設定，Twitch OAuth 相關功能將無法正常運作。"
    );
  }

  if (env.adminTwitchUserIds.length === 0) {
    console.warn(
      "[backend/env] ADMIN_TWITCH_USER_IDS 尚未設定，/api/admin/* 與 /api/monitoring 將拒絕所有請求。"
    );
  }
}

// production 的 APP_JWT_SECRET 必須夠長且不是範本佔位值，
// 否則直接照抄 .env.example 也能啟動，JWT 可被偽造。不符就啟動時 throw。
const JWT_SECRET_MIN_LENGTH = 32;
const JWT_SECRET_PLACEHOLDER_PATTERN =
  /your[_-]?jwt[_-]?secret|replace[_-]?with|change[_-]?(me|this|in[_-]?production)|do[_-]?not[_-]?use|placeholder|example/i;

if (isProduction) {
  if (env.jwtSecret.length < JWT_SECRET_MIN_LENGTH) {
    throw new Error(
      `[backend/env] APP_JWT_SECRET 長度不足（production 需至少 ${JWT_SECRET_MIN_LENGTH} 字元）。`
    );
  }
  if (JWT_SECRET_PLACEHOLDER_PATTERN.test(env.jwtSecret)) {
    throw new Error("[backend/env] APP_JWT_SECRET 仍是範本佔位值，production 請改用隨機密鑰。");
  }
}

// production 的 VIEWER_TOKEN_ENCRYPTION_KEY 啟動時即檢查
// base64 解碼後為 32 bytes，並拒絕 repo 內公開的已知金鑰
// （.env.test.example 範例、setupTests.ts 測試用），避免照抄範例上線。
const ENCRYPTION_KEY_BYTES = 32;
const KNOWN_PUBLIC_ENCRYPTION_KEYS = new Set([
  "dmlld2VyLXRva2VuLWVuY3J5cHRpb24ta2V5LTMyISE=",
  "dGVzdC1lbmNyeXB0aW9uLWtleS0zMi1ieXRlcyEhISE=",
]);
const ENCRYPTION_KEY_HINT = "請用 `openssl rand -base64 32` 產生新金鑰";

if (isProduction) {
  const encKey = env.viewerTokenEncryptionKey.trim();
  if (Buffer.from(encKey, "base64").length !== ENCRYPTION_KEY_BYTES) {
    throw new Error(
      `[backend/env] VIEWER_TOKEN_ENCRYPTION_KEY 必須是 base64 編碼的 ${ENCRYPTION_KEY_BYTES} bytes 金鑰，${ENCRYPTION_KEY_HINT}。`
    );
  }
  if (KNOWN_PUBLIC_ENCRYPTION_KEYS.has(encKey)) {
    throw new Error(
      `[backend/env] VIEWER_TOKEN_ENCRYPTION_KEY 是 repo 內公開的範例/測試金鑰，${ENCRYPTION_KEY_HINT}。`
    );
  }
}

// production 有設 EVENTSUB_SECRET 時，必須至少 32 字元且不是
// 範本佔位值（.env.example / README 的 your_..._secret...），否則照抄範本
// 上線就能自行簽出合法 HMAC，偽造 EventSub 事件。
const EVENTSUB_SECRET_MIN_LENGTH = 32;
const EVENTSUB_SECRET_PLACEHOLDER_PATTERN =
  /your[_-]?(eventsub|random)?[_-]?secret|replace[_-]?with|at[_-]?least[_-]?\d+[_-]?chars|change[_-]?(me|this|in[_-]?production)|do[_-]?not[_-]?use|placeholder|example/i;

// 空字串視同未設（middleware/server.ts 也視為未設定），避免 compose 留空變數就起不來。
const eventsubSecret = process.env.EVENTSUB_SECRET;
// EVENTSUB_ENABLED=true 卻缺 secret/callback 時 server 只會印
// 「未啟用」就跳過，容易誤以為已啟用；production 先警告（不擋啟動）。
if (
  isProduction &&
  readEnv("EVENTSUB_ENABLED") &&
  (!eventsubSecret || !readEnv("EVENTSUB_CALLBACK_URL"))
) {
  console.warn(
    "[backend/env] EVENTSUB_ENABLED=true 但 EVENTSUB_SECRET 或 EVENTSUB_CALLBACK_URL 未設定，EventSub 將不會啟用。"
  );
}
if (isProduction && eventsubSecret) {
  if (eventsubSecret.length < EVENTSUB_SECRET_MIN_LENGTH) {
    throw new Error(
      `[backend/env] EVENTSUB_SECRET 長度不足（production 需至少 ${EVENTSUB_SECRET_MIN_LENGTH} 字元）。`
    );
  }
  if (EVENTSUB_SECRET_PLACEHOLDER_PATTERN.test(eventsubSecret)) {
    throw new Error("[backend/env] EVENTSUB_SECRET 仍是範本佔位值，production 請改用隨機密鑰。");
  }
}

// exchange 共用密鑰未設時 exchange 限流
// 退回共用 egress IP 計數，匿名灌流量可耗盡正常登入額度；不擋啟動
// （退回行為維持不變，Vercel 與 VPS 需同步設定才能啟用），只在
// production warn 提醒。有設時比照 EVENTSUB_SECRET：至少 32 字元且非
// 範本佔位值，否則任何人都能照範本簽出合法 HMAC 偽造客戶端 IP 桶。
const EXCHANGE_SECRET_MIN_LENGTH = 32;
const EXCHANGE_SECRET_PLACEHOLDER_PATTERN =
  /your[_-]?(exchange|random)?[_-]?secret|replace[_-]?with|at[_-]?least[_-]?\d+[_-]?chars|change[_-]?(me|this|in[_-]?production)|do[_-]?not[_-]?use|placeholder|example/i;

const exchangeSecret = process.env.EXCHANGE_CLIENT_IP_SECRET;
// REQUIRED 旗標的 fail-fast 在 env-schema validateEnv；
// 此處讀取讓 env 守衛測試看得到消費端。
void readEnv("EXCHANGE_CLIENT_IP_SECRET_REQUIRED");
if (isProduction) {
  if (!exchangeSecret) {
    console.warn(
      "[backend/env] EXCHANGE_CLIENT_IP_SECRET 尚未設定，exchange 限流將以共用來源 IP 計數；請與前端 Vercel 設定相同隨機密鑰（至少 32 字元），兩邊確認生效後可設 EXCHANGE_CLIENT_IP_SECRET_REQUIRED=true 改為未設即啟動失敗。"
    );
  } else if (exchangeSecret.length < EXCHANGE_SECRET_MIN_LENGTH) {
    throw new Error(
      `[backend/env] EXCHANGE_CLIENT_IP_SECRET 長度不足（production 需至少 ${EXCHANGE_SECRET_MIN_LENGTH} 字元）。`
    );
  } else if (EXCHANGE_SECRET_PLACEHOLDER_PATTERN.test(exchangeSecret)) {
    throw new Error(
      "[backend/env] EXCHANGE_CLIENT_IP_SECRET 仍是範本佔位值，production 請改用隨機密鑰。"
    );
  }
}

// 驗證加密金鑰格式（測試環境中跳過，因為環境變數在 setupTests.ts 中設置）
if (!isTest) {
  if (!env.viewerTokenEncryptionKey) {
    // 錯誤訊息不再附具體金鑰，改提示產生方式。
    throw new Error(
      `[backend/env] VIEWER_TOKEN_ENCRYPTION_KEY 未設定，請提供 32-byte base64 key（${ENCRYPTION_KEY_HINT}）。`
    );
  }

  if (!env.jwtSecret) {
    throw new Error("[backend/env] APP_JWT_SECRET 未設定，請提供安全的 JWT 密鑰。");
  }
}
