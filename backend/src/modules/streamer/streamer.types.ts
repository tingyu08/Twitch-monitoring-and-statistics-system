// streamer 公開型別自 streamer.service.ts 拆出，
// facade 以 export type re-export，呼叫端零修改。
// DTO 以 zod schema 為單一來源、型別由 schema 推導；
// 快取讀回（Redis JSON）用同一 schema 驗證，形狀不漂移。
import { z } from "zod";

export const streamerSummarySchema = z.object({
  totalStreamHours: z.number(),
  totalStreamSessions: z.number(),
  avgStreamDurationMinutes: z.number(),
  range: z.string(), // '7d' | '30d' | '90d'
  // 必填——唯一產生點 getStreamerSummary 兩分支恆回 false，
  // 與 openapi.yaml required 及前端產生型別對齊（此前後端 optional
  // 與 yaml required 不一致）。channel 缺失佔位分支是否應回 true
  // 讓 UI dataSyncing 警告出現，屬產品決策、現況維持 false。
  isEstimated: z.boolean(),
});
export type StreamerSummary = z.infer<typeof streamerSummarySchema>;

export const timeSeriesDataPointSchema = z.object({
  date: z.string(), // ISO date string (YYYY-MM-DD)
  totalHours: z.number(),
  sessionCount: z.number(),
});
export type TimeSeriesDataPoint = z.infer<typeof timeSeriesDataPointSchema>;

export const timeSeriesResponseSchema = z.object({
  range: z.string(),
  granularity: z.enum(["day", "week"]),
  data: z.array(timeSeriesDataPointSchema),
  // isEstimated 移除——恆 false 且前端無消費者（hook 只讀 data）。
});
export type TimeSeriesResponse = z.infer<typeof timeSeriesResponseSchema>;

export interface HeatmapCell {
  dayOfWeek: number; // 0=週日, 1=週一, ..., 6=週六
  hour: number; // 0-23
  value: number; // 開台時數
}

export interface HeatmapResponse {
  range: string;
  data: HeatmapCell[];
  // isEstimated 移除——恆 false 且前端無消費者（hook 只讀 data）。
}

export const gameStatsSchema = z.object({
  gameName: z.string(),
  totalHours: z.number(),
  avgViewers: z.number(),
  peakViewers: z.number(),
  streamCount: z.number(),
  percentage: z.number(),
});
export type GameStats = z.infer<typeof gameStatsSchema>;

export const viewerTrendPointSchema = z.object({
  /** StreamSession id，供 stream-hourly?sessionId= 精準查詢 */
  sessionId: z.string(),
  date: z.string(),
  title: z.string(),
  // false = 整場沒有觀眾數採樣（直播比採樣間隔短）：avgViewers 與
  // peakViewers 的 0 只是佔位，顯示端必須標示無採樣，不可印成 0 人
  hasViewerSamples: z.boolean(),
  avgViewers: z.number(),
  peakViewers: z.number(),
  durationHours: z.number(),
  category: z.string(),
});
export type ViewerTrendPoint = z.infer<typeof viewerTrendPointSchema>;
