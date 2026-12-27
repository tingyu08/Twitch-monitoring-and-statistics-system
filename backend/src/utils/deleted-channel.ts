/**
 * 刪帳頻道匿名化後寫入 channels 的佔位值，寫入端（保留清理）與
 * 排除端（追蹤同步重新啟用、直播狀態查詢、前端顯示）必須共用
 * 同一份定義：前綴若各寫一份字面，改一處漏一處，假 ID 就會
 * 進 Helix 批次整批失敗。前端跨包無法 import 本檔，在
 * frontend/src/lib/deleted-channel.ts 有一份鏡像，由守衛測試
 * 鎖定兩邊名稱一致、且字面不得出現在定義檔以外。
 */
export const DELETED_CHANNEL_ID_PREFIX = "DELETED_CHANNEL_";
export const DELETED_CHANNEL_NAME = "已刪除頻道";

/**
 * SQL LIKE 比對前綴的 pattern：底線在 LIKE 是萬用字元，必須跳脫
 * 才比對字面。綁定參數的 LIKE 預設跳脫字元為反斜線，不需 ESCAPE。
 */
export const DELETED_CHANNEL_ID_LIKE_PATTERN = `${DELETED_CHANNEL_ID_PREFIX.replace(/_/g, "\\_")}%`;
