import { z } from "zod";

/**
 * Extension API 路由的 Zod 驗證 schemas
 */

// 第 6 輪審查 BY：Twitch login 只含英數與底線、最長 25 字。不設最短 4 字：
// 早期帳號有更短的 login，誤擋會讓該頻道心跳永遠 400。大小寫都收（extension
// 送小寫，但 getCachedChannelId 的查詢不在這裡管）。
const TWITCH_LOGIN_REGEX = /^[A-Za-z0-9_]+$/;

// POST /api/extension/heartbeat - 擴充功能心跳
export const heartbeatSchema = {
  body: z.object({
    channelName: z.string().min(1).max(25).regex(TWITCH_LOGIN_REGEX),
    // 第 6 輪審查 BY：timestamp 限長並要求 ISO 8601（extension 送 toISOString()，
    // 24 字元、Z 結尾）。舊寫法任意長度的可解析字串會原樣進 dedupKey，超過
    // btree 索引列大小上限時 PG 回 54000，整批 flush 卡住。
    timestamp: z.string().max(40).datetime({ offset: true }),
    duration: z.number().int().positive().max(3600),
    // 第 6 輪審查 EW：送出當下的客戶端時間，後端校正時鐘誤差用。
    // optional 維持舊版 extension 相容；validateRequest 會剝掉未知欄位，
    // 不加進 schema handler 就讀不到。
    sentAt: z.string().max(40).datetime({ offset: true }).optional(),
  }),
};
