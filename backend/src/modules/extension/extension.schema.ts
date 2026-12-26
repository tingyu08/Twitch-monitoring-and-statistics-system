import { z } from "zod";

import { MAX_HEARTBEAT_DURATION_SECONDS } from "../../types/db-values";
import type { HeartbeatRequestPayload } from "../../types/heartbeat-contract";

/**
 * Extension API 路由的 Zod 驗證 schemas
 */

// Twitch login 只含英數與底線、最長 25 字。不設最短 4 字：
// 早期帳號有更短的 login，誤擋會讓該頻道心跳永遠 400。大小寫都收（extension
// 送小寫，但 getCachedChannelId 的查詢不在這裡管）。
const TWITCH_LOGIN_REGEX = /^[A-Za-z0-9_]+$/;

// POST /api/extension/heartbeat - 擴充功能心跳
// 刻意不加 strict query（與 client-error 同類豁免）。
// 必填欄位放錯到 query 本來就因 body 缺欄位 400；extension 把 4xx 當
// 永久失敗刪 pending，未來版本多帶 query 參數會靜默遺失觀看時數。
export const heartbeatSchema = {
  body: z.object({
    channelName: z.string().min(1).max(25).regex(TWITCH_LOGIN_REGEX),
    // timestamp 限長並要求 ISO 8601（extension 送 toISOString()，
    // 24 字元、Z 結尾）。舊寫法任意長度的可解析字串會原樣進 dedupKey，超過
    // btree 索引列大小上限時 PG 回 54000，整批 flush 卡住。
    timestamp: z.string().max(40).datetime({ offset: true }),
    duration: z.number().int().positive().max(MAX_HEARTBEAT_DURATION_SECONDS),
    // 送出當下的客戶端時間，後端校正時鐘誤差用。
    // optional 維持舊版 extension 相容；validateRequest 會剝掉未知欄位，
    // 不加進 schema handler 就讀不到。
    sentAt: z.string().max(40).datetime({ offset: true }).optional(),
  }),
};

// zod 形狀與契約嚴格相等——契約新增 optional 欄位而
// schema 沒加時 validateRequest 會剝掉未知欄位、後端靜默讀不到，
// 單向可指派抓不到，必須 Equal。改契約先改這裡讓它紅。
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const _heartbeatContractCheck: Equal<
  z.infer<typeof heartbeatSchema.body>,
  HeartbeatRequestPayload
> = true;
void _heartbeatContractCheck;

// DTO 由 Zod schema 推導單一來源（與 heartbeat-contract Equal 鎖定）。
export type HeartbeatDto = z.infer<typeof heartbeatSchema.body>;
