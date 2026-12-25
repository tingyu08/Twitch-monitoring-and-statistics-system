import { getApiUrl } from "./getApiUrl";
import { httpClient } from "./httpClient";

/**
 * 開台統計總覽資料
 */
export interface StreamerSummary {
  range: "7d" | "30d" | "90d";
  totalStreamHours: number;
  totalStreamSessions: number;
  avgStreamDurationMinutes: number;
  isEstimated: boolean;
}

/**
 * 取得實況主在指定期間的開台統計總覽
 * @param range - 時間範圍 ('7d' | '30d' | '90d')
 * @returns 開台統計總覽
 */
export async function getStreamerSummary(
  range: "7d" | "30d" | "90d" = "30d"
): Promise<StreamerSummary> {
  return httpClient<StreamerSummary>(`/api/streamer/me/summary?range=${range}`);
}

/**
 * 時間序列資料點
 */
export interface TimeSeriesDataPoint {
  date: string; // ISO date string (YYYY-MM-DD)
  totalHours: number;
  sessionCount: number;
}

/**
 * 時間序列回應
 */
export interface TimeSeriesResponse {
  range: string;
  granularity: "day" | "week";
  data: TimeSeriesDataPoint[];
  isEstimated?: boolean;
}

/**
 * 取得實況主時間序列資料
 * @param range - 時間範圍 ('7d' | '30d' | '90d')
 * @param granularity - 時間粒度 ('day' | 'week')
 * @returns 時間序列資料
 */
export async function getStreamerTimeSeries(
  range: "7d" | "30d" | "90d" = "30d",
  granularity: "day" | "week" = "day"
): Promise<TimeSeriesResponse> {
  return httpClient<TimeSeriesResponse>(
    `/api/streamer/me/time-series?range=${range}&granularity=${granularity}`
  );
}

/**
 * Heatmap 資料格
 */
export interface HeatmapCell {
  dayOfWeek: number; // 0=週日, 1=週一, ..., 6=週六
  hour: number; // 0-23
  value: number; // 該時段的開台時數 (小時)
}

/**
 * Heatmap 回應
 */
export interface HeatmapResponse {
  range: string;
  data: HeatmapCell[];
  maxValue: number;
  minValue: number;
  isEstimated?: boolean;
}

/**
 * 取得實況主 Heatmap 資料
 * @param range - 時間範圍 ('7d' | '30d' | '90d')
 * @returns Heatmap 資料
 */
export async function getStreamerHeatmap(
  range: "7d" | "30d" | "90d" = "30d"
): Promise<HeatmapResponse> {
  return httpClient<HeatmapResponse>(`/api/streamer/me/heatmap?range=${range}`);
}

/**
 * 訂閱數資料點
 */
export interface SubscriptionDataPoint {
  date: string; // ISO date string (YYYY-MM-DD)
  subsTotal: number | null; // 當日訂閱總數
  subsDelta: number | null; // 相較前一日的淨變化
}

/**
 * 訂閱趨勢回應
 */
export interface SubscriptionTrendResponse {
  range: "7d" | "30d" | "90d";
  data: SubscriptionDataPoint[];
  hasExactData: boolean; // 是否為精確資料（總是 false，因為是每日快照）
  isEstimated: boolean; // 是否為估算值（總是 true）
  estimateSource: string; // 估算來源（例如 'daily_snapshot'）
  minDataDays: number; // 建議最少資料天數（例如 7）
  currentDataDays: number; // 目前可用資料天數
}

/**
 * 取得實況主訂閱趨勢資料
 * @param range - 時間範圍 ('7d' | '30d' | '90d')
 * @returns 訂閱趨勢資料
 */
export async function getStreamerSubscriptionTrend(
  range: "7d" | "30d" | "90d" = "30d"
): Promise<SubscriptionTrendResponse> {
  return httpClient<SubscriptionTrendResponse>(
    `/api/streamer/me/subscription-trend?range=${range}`
  );
}

/**
 * 遊戲/分類統計資料
 */
export interface GameStats {
  gameName: string;
  totalHours: number;
  avgViewers: number;
  peakViewers: number;
  streamCount: number;
  percentage: number;
}

/**
 * 取得實況主遊戲/分類統計
 */
export async function getStreamerGameStats(
  range: "7d" | "30d" | "90d" = "30d"
): Promise<GameStats[]> {
  return httpClient<GameStats[]>(`/api/streamer/me/game-stats?range=${range}`);
}

/**
 * VOD/Video 資料結構
 */
export interface StreamerVideo {
  twitchVideoId: string;
  title: string;
  url: string;
  thumbnailUrl: string | null;
  viewCount: number;
  duration: string;
  type: string;
  createdAt: string;
  publishedAt: string;
}

export interface VideoResponse {
  data: StreamerVideo[];
  total: number;
  page: number;
  totalPages: number;
}

/**
 * 取得實況主 VOD 列表
 */
export async function getStreamerVideos(page = 1, limit = 20): Promise<VideoResponse> {
  return httpClient<VideoResponse>(`/api/streamer/me/videos?page=${page}&limit=${limit}`);
}

/**
 * Clip 資料結構
 */
export interface StreamerClip {
  twitchClipId: string;
  title: string;
  url: string;
  embedUrl: string | null;
  thumbnailUrl: string | null;
  viewCount: number;
  duration: number;
  createdAt: string;
  gameId: string | null;
  creatorName: string | null;
}

export interface ClipResponse {
  data: StreamerClip[];
  total: number;
  page: number;
  totalPages: number;
  // pageParams: any; // React Query Infinite Query 需要
}

/**
 * 取得實況主 Clip 列表
 */
export async function getStreamerClips(page = 1, limit = 20): Promise<ClipResponse> {
  return httpClient<ClipResponse>(`/api/streamer/me/clips?page=${page}&limit=${limit}`);
}

/**
 * 頻道設定 / 模板（第 6 輪審查 VQ / ARC-6：StreamSettingsEditor 改
 * useQuery/useMutation，抓取集中在這裡）。URL 經 getApiUrl 與遷移前
 * 一致；設定讀寫會打 Twitch API（後端單次上限 10 秒、可能重試），
 * 逾時給 30 秒，避免 httpClient 預設 15 秒先斷。
 */
const STREAM_SETTINGS_TIMEOUT_MS = 30_000;

export interface ChannelSettings {
  title: string;
  gameId: string;
  gameName: string;
  tags: string[];
  language: string;
}

export interface GameSearchResult {
  id: string;
  name: string;
  boxArtUrl: string;
}

export interface StreamTemplate {
  id: string;
  templateName: string;
  title: string;
  // DB 欄位可為 null（舊模板可能只存了 gameId）。
  gameId: string | null;
  gameName: string | null;
  tags: string[];
  language: string;
}

export interface SaveStreamSettingsPayload {
  title?: string;
  gameId?: string;
  tags: string[];
}

export interface CreateStreamTemplatePayload {
  templateName: string;
  title: string;
  gameId?: string;
  gameName?: string;
  tags: string[];
}

export function getStreamSettings(signal?: AbortSignal): Promise<ChannelSettings> {
  return httpClient<ChannelSettings>(getApiUrl("/api/streamer/settings"), {
    signal,
    timeout: STREAM_SETTINGS_TIMEOUT_MS,
  });
}

export function saveStreamSettings(payload: SaveStreamSettingsPayload): Promise<unknown> {
  return httpClient(getApiUrl("/api/streamer/settings"), {
    method: "POST",
    body: JSON.stringify(payload),
    timeout: STREAM_SETTINGS_TIMEOUT_MS,
  });
}

export function searchStreamGames(
  query: string,
  signal?: AbortSignal
): Promise<GameSearchResult[]> {
  return httpClient<GameSearchResult[]>(
    getApiUrl(`/api/streamer/games/search?q=${encodeURIComponent(query)}`),
    { signal, timeout: STREAM_SETTINGS_TIMEOUT_MS }
  );
}

export function getStreamTemplates(signal?: AbortSignal): Promise<StreamTemplate[]> {
  return httpClient<StreamTemplate[]>(getApiUrl("/api/streamer/templates"), {
    signal,
    timeout: STREAM_SETTINGS_TIMEOUT_MS,
  });
}

export function createStreamTemplate(payload: CreateStreamTemplatePayload): Promise<unknown> {
  return httpClient(getApiUrl("/api/streamer/templates"), {
    method: "POST",
    body: JSON.stringify(payload),
    timeout: STREAM_SETTINGS_TIMEOUT_MS,
  });
}

export function deleteStreamTemplate(id: string): Promise<unknown> {
  return httpClient(getApiUrl(`/api/streamer/templates/${id}`), {
    method: "DELETE",
    timeout: STREAM_SETTINGS_TIMEOUT_MS,
  });
}
