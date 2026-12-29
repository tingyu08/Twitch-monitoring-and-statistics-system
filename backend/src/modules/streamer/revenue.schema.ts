import { z } from "zod";
import type { QueryOf } from "../../middlewares/validate.middleware";

/**
 * Revenue API 路由的 Zod 驗證 schemas
 *
 * 讀取端點 handler 有讀 req.query 者一律 strict query
 * （誤拼 ?day=7、?fromat=pdf 以前靜默用預設天數/CSV，匯出檔案範圍與
 * 請求不符）。schema 只宣告已知鍵為 optional string 擋未知鍵與重複
 * 參數，值的驗證維持 controller 原有 BAD_REQUEST 語意。
 */

// POST /api/streamer/revenue/sync - 手動同步（無參數）
// ?dryRun=true 以前靜默忽略、照樣真同步；query+body strict 空物件。
export const syncRevenueSchema = {
  query: z.strictObject({}),
  body: z.strictObject({}),
};

// GET /api/streamer/revenue/subscriptions、/bits?days=30
export const revenueDaysQuerySchema = {
  query: z.strictObject({
    days: z.string().optional(),
  }),
};

// GET /api/streamer/revenue/top-supporters?limit=10&days=30（days 省略＝30，與 /bits 一致）
export const revenueTopSupportersQuerySchema = {
  query: z.strictObject({
    limit: z.string().optional(),
    days: z.string().optional(),
  }),
};

// GET /api/streamer/revenue/export?format=csv&days=30
export const revenueExportQuerySchema = {
  query: z.strictObject({
    days: z.string().optional(),
    format: z.string().optional(),
  }),
};

// DTO 由 Zod schema 推導單一來源，handler 以此標註 req，不手寫形狀。
export type RevenueDaysQuery = QueryOf<typeof revenueDaysQuerySchema>;
export type RevenueTopSupportersQuery = QueryOf<typeof revenueTopSupportersQuerySchema>;
export type RevenueExportQuery = QueryOf<typeof revenueExportQuerySchema>;
