import { createHmac, randomBytes } from "crypto";

// 第 6 輪審查 DP：info/warn/error 不得帶 viewerId / userId / twitchUserId 明文，否則
// production log 會累積個人行為時間軸，刪帳也清不到。需要關聯錯誤時改用 hashLogId()
// 產生短 hash。用 HMAC 而非裸 sha256：Twitch ID 是短數字，裸 hash 可直接暴力反推。
// LOG_ID_HASH_KEY 未設定時用每個行程的隨機 key（同一行程內可關聯，重啟後不可連結）。
// 獨立於 logger.ts：許多測試整個 mock 掉 utils/logger，放在這裡才不會變成 undefined。
// 第 6 輪審查 DW G1：key 延遲到第一次 hash 才產生。cache-manager / redis-client 也引入本檔，
// 模組載入時就呼叫 randomBytes 會讓 mock 掉 crypto.randomBytes 的測試在 import 階段就崩潰。
let logIdHashKey: string | null = null;

function getLogIdHashKey(): string {
  if (logIdHashKey === null) {
    logIdHashKey = process.env.LOG_ID_HASH_KEY || randomBytes(32).toString("hex");
  }
  return logIdHashKey;
}

export function hashLogId(id: string | number | null | undefined): string {
  if (id === null || id === undefined || id === "") {
    return "none";
  }
  return createHmac("sha256", getLogIdHashKey()).update(String(id)).digest("hex").slice(0, 10);
}

// 第 6 輪審查 DW G1：cache key / tag / pattern 常含 viewerId、channelId、streamerId
// （如 `viewer:123:channel:456:stats:7d`），WARN log 原樣寫出等於洩漏觀看關係。
// 只保留第一段前綴類別（`viewer` / `channel-detail-all` 等，便於分辨哪類快取出錯），
// 其餘片段整段 HMAC，同一 key 在同一行程內仍可關聯。去掉 Redis 內部前綴與 glob `*`。
const CACHE_KEY_CATEGORY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;

export function redactCacheKeyForLog(key: string | null | undefined): string {
  if (key === null || key === undefined || key === "") {
    return "none";
  }
  const stripped = String(key)
    .replace(/^bmad:cache(?:-tagz?)?:/, "")
    .replace(/\*/g, "");
  if (stripped === "") {
    return "none";
  }
  const separatorIndex = stripped.indexOf(":");
  const head = separatorIndex === -1 ? "" : stripped.slice(0, separatorIndex);
  // 沒有分隔符（可能整段就是 id）或第一段不像類別時整段 hash，不冒險原樣輸出
  if (!CACHE_KEY_CATEGORY_PATTERN.test(head)) {
    return `key:#${hashLogId(stripped)}`;
  }
  const rest = stripped.slice(separatorIndex + 1);
  return rest ? `${head}:#${hashLogId(rest)}` : head;
}
