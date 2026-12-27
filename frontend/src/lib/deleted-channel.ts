/**
 * 後端刪帳頻道匿名化寫入的佔位名稱（backend/src/utils/deleted-channel.ts
 * 的鏡像，跨包無法共用同一份定義）。前端以此判斷頻道已匿名化：
 * 名稱不是 Twitch login，不顯示 @名稱與外連。兩邊值由後端守衛
 * 測試鎖定一致，改值必須兩邊一起改。
 */
export const DELETED_CHANNEL_NAME = "已刪除頻道";
