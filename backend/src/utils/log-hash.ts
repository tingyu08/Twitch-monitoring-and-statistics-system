import { createHmac, randomBytes } from "crypto";

// 第 6 輪審查 DP：info/warn/error 不得帶 viewerId / userId / twitchUserId 明文，否則
// production log 會累積個人行為時間軸，刪帳也清不到。需要關聯錯誤時改用 hashLogId()
// 產生短 hash。用 HMAC 而非裸 sha256：Twitch ID 是短數字，裸 hash 可直接暴力反推。
// LOG_ID_HASH_KEY 未設定時用每個行程的隨機 key（同一行程內可關聯，重啟後不可連結）。
// 獨立於 logger.ts：許多測試整個 mock 掉 utils/logger，放在這裡才不會變成 undefined。
const LOG_ID_HASH_KEY = process.env.LOG_ID_HASH_KEY || randomBytes(32).toString("hex");

export function hashLogId(id: string | number | null | undefined): string {
  if (id === null || id === undefined || id === "") {
    return "none";
  }
  return createHmac("sha256", LOG_ID_HASH_KEY).update(String(id)).digest("hex").slice(0, 10);
}
