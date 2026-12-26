// ADZ（rescore-2 #1）：streamer 公開型別自 streamer.service.ts 拆出，
// facade 以 export type re-export，呼叫端零修改。

export interface StreamerSummary {
  totalStreamHours: number;
  totalStreamSessions: number;
  avgStreamDurationMinutes: number;
  range: string; // '7d' | '30d' | '90d'
  // ACE：必填——唯一產生點 getStreamerSummary 兩分支恆回 false，
  // 與 openapi.yaml required 及前端產生型別對齊（此前後端 optional
  // 與 yaml required 不一致）。channel 缺失佔位分支是否應回 true
  // 讓 UI dataSyncing 警告出現，屬產品決策、現況維持 false。
  isEstimated: boolean;
}

export interface TimeSeriesDataPoint {
  date: string; // ISO date string (YYYY-MM-DD)
  totalHours: number;
  sessionCount: number;
}

export interface TimeSeriesResponse {
  range: string;
  granularity: "day" | "week";
  data: TimeSeriesDataPoint[];
  // ABY：isEstimated 移除——恆 false 且前端無消費者（hook 只讀 data）。
}

export interface HeatmapCell {
  dayOfWeek: number; // 0=週日, 1=週一, ..., 6=週六
  hour: number; // 0-23
  value: number; // 開台時數
}

export interface HeatmapResponse {
  range: string;
  data: HeatmapCell[];
  // ABY：isEstimated 移除——恆 false 且前端無消費者（hook 只讀 data）。
}

export interface GameStats {
  gameName: string;
  totalHours: number;
  avgViewers: number;
  peakViewers: number;
  streamCount: number;
  percentage: number;
}

export interface ViewerTrendPoint {
  /** StreamSession id，供 stream-hourly?sessionId= 精準查詢 */
  sessionId: string;
  date: string;
  title: string;
  avgViewers: number;
  peakViewers: number;
  durationHours: number;
  category: string;
}
