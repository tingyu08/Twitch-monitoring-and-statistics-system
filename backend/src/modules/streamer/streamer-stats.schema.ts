import { z } from "zod";
import type { QueryOf } from "../../middlewares/validate.middleware";

/**
 * Streamer 統計讀取端點的 Zod 驗證 schemas
 *
 * handler 有讀 req.query 者一律 strict query，誤拼
 * ?rang=7d 以前靜默用預設 30d、看起來像查無變化。schema 只宣告已知
 * 鍵為 optional string 擋未知鍵與重複參數（重複 range 以前取第一個，
 * 現在 400），值的驗證維持 handler 原有 BAD_REQUEST/夾值語意。
 * 公開 videos/clips 豁免：前端實際送 ?page=&limit= 而 handler 固定回
 * 6 筆，strict 會弄壞正式畫面（見 viewer.ts getChannelVideos/Clips）。
 */

// GET /api/streamer/me/summary|heatmap|subscription-trend|game-stats?range=30d
// GET /api/streamer/:streamerId/game-stats|viewer-trends?range=30d
// GET /api/streamer/:streamerId/summary?range=30d（開發模式端點）
export const rangeQuerySchema = {
  query: z.strictObject({
    range: z.string().optional(),
  }),
};

// GET /api/streamer/me/time-series?range=30d&granularity=day
export const timeSeriesQuerySchema = {
  query: z.strictObject({
    range: z.string().optional(),
    granularity: z.string().optional(),
  }),
};

// GET /api/streamer/me/videos|clips?page=1&limit=20
// 夾值正規化只處理值，未知鍵（?limt=5 靜默用預設 20）仍須擋。
export const paginationQuerySchema = {
  query: z.strictObject({
    page: z.string().optional(),
    limit: z.string().optional(),
  }),
};

// GET /api/streamer/:streamerId/stream-hourly?sessionId=<id> 或 ?date=YYYY-MM-DD
// ?sessionid=X&date=D 誤拼以前靜默回當天最早一場（錯的場次）。
export const streamHourlyQuerySchema = {
  query: z.strictObject({
    sessionId: z.string().optional(),
    date: z.string().optional(),
  }),
};

// DTO 由 Zod schema 推導單一來源，handler 以此標註 req，不手寫形狀。
export type RangeQuery = QueryOf<typeof rangeQuerySchema>;
export type TimeSeriesQuery = QueryOf<typeof timeSeriesQuerySchema>;
export type PaginationQuery = QueryOf<typeof paginationQuerySchema>;
export type StreamHourlyQuery = QueryOf<typeof streamHourlyQuerySchema>;
