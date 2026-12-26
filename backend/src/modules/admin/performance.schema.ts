import { z } from "zod";
import type { QueryOf } from "../../middlewares/validate.middleware";

/**
 * Admin Performance API 路由的 Zod 驗證 schemas
 */

// POST /api/admin/performance/reset（及舊 /api/monitoring/reset 轉址）
// 原本無驗證，?dryRun=true 在非 production 會真重置
// 指標；舊路徑 307 轉址還會丟掉 query。兩條路徑都掛同一 schema，
// query+body strict 空物件，誤用直接 400（production 帶參數亦先 400，
// 無參數維持 handler 的 403）。
export const resetPerformanceSchema = {
  query: z.strictObject({}),
  body: z.strictObject({}),
};

// GET /api/admin/performance/queues/failed?limit=20
// handler 有讀 req.query.limit 就必須 strict（誤拼 ?limt=5 以前
// 靜默用預設 20）；值的夾值正規化維持 handler 原行為，schema 只擋
// 未知鍵與重複參數。
export const failedQueuesSchema = {
  query: z.strictObject({
    limit: z.string().optional(),
  }),
};

// DTO 由 Zod schema 推導單一來源，handler 以此標註 req，不手寫形狀。
export type FailedQueuesQuery = QueryOf<typeof failedQueuesSchema>;
