import { getApiUrl } from "./getApiUrl";
import { httpClient } from "./httpClient";
import {
  arrayField,
  isRecord,
  isRecordArray,
  optionalBoolean,
  optionalNumber,
  optionalNullableString,
  optionalString,
  optionalStringArray,
} from "./response-guards";
import type { components } from "./openapi-types";

/**
 * WQ（TEST-7/TYP-2 殘餘）：型別改由 docs/technical/api/openapi.yaml
 * 以 openapi-typescript 產生（openapi-types.ts，勿手改），本檔只保留
 * 前端名稱別名與 httpClient 呼叫。後端改欄位時先改 yaml、跑
 * `npm run generate:api-types`，使用處會在編譯期爆掉，不再手寫漂移。
 * payload 是前端窄子集（tags 必填），以衍生型別鎖住，不直接別名
 * 後端 request schema（全 optional 會讓表單漏送 tags 不被提醒）。
 */
type Schemas = components["schemas"];

export type StreamerSummary = Schemas["StreamerSummary"];
export type TimeSeriesDataPoint = Schemas["TimeSeriesDataPoint"];
export type TimeSeriesResponse = Schemas["TimeSeriesResponse"];
export type HeatmapCell = Schemas["HeatmapCell"];
export type HeatmapResponse = Schemas["HeatmapResponse"];
export type SubscriptionDataPoint = Schemas["SubscriptionDataPoint"];
export type SubscriptionTrendResponse = Schemas["SubscriptionTrendResponse"];
export type GameStats = Schemas["GameStats"];
export type StreamerVideo = Schemas["StreamerVideo"];
export type VideoResponse = Schemas["VideoResponse"];
export type StreamerClip = Schemas["StreamerClip"];
export type ClipResponse = Schemas["ClipResponse"];
/**
 * 公開頻道 VOD/Clip（WE/TYP-2 與 /me 拆開、WQ 文件化）：後端公開
 * 端點讀精簡表，video 無 type/createdAt、clip 無 embedUrl/gameId 且
 * creatorName 固定 null；忽略 page/limit、固定回 6 筆，total 只是
 * 本次回傳筆數。
 */
export type PublicChannelVideo = Schemas["PublicChannelVideo"];
export type PublicVideoResponse = Schemas["PublicVideoResponse"];
export type PublicChannelClip = Schemas["PublicChannelClip"];
export type PublicClipResponse = Schemas["PublicClipResponse"];
export type ChannelSettings = Schemas["ChannelSettings"];
export type GameSearchResult = Schemas["GameSearchResult"];
export type StreamTemplate = Schemas["StreamTemplate"];

type UpdateChannelSettingsRequest = Schemas["UpdateChannelSettingsRequest"];
type CreateTemplateRequest = Schemas["CreateTemplateRequest"];

/** 前端儲存設定 payload：title/gameId 選填、tags 必填（窄子集）。 */
export type SaveStreamSettingsPayload = Pick<UpdateChannelSettingsRequest, "title" | "gameId"> &
  Required<Pick<UpdateChannelSettingsRequest, "tags">>;

/** 前端建立模板 payload：tags 必填、不送 language（窄子集）。 */
export type CreateStreamTemplatePayload = Omit<CreateTemplateRequest, "tags" | "language"> &
  Required<Pick<CreateTemplateRequest, "tags">>;

/**
 * ZQ（TYP-4）：統計/設定/模板回應守衛。錨點欄位（data 陣列、title/
 * tags）形狀錯誤時以前會靜默變成空圖表/空表單，存檔甚至可能清掉
 * tags；守衛擋下走既有錯誤路徑。其餘欄位存在才驗（子集 mock 相容）。
 */
/**
 * ADS（rescore-2 #80）：四守衛逐筆/欄位加深（原只驗頂層，壞筆進圖表
 * reduce/split 才爆，且 bootstrap 首載未驗直接寫快取）。分級比照 ACY：
 * 圖表/卡片裸讀會 throw 或印 NaN/undefined 者必填；缺席只少標籤者
 * 存在才驗（isEstimated）；UI 未讀不驗。後端四端點全欄必回。
 */
export function isStreamerSummary(data: unknown): data is StreamerSummary {
  return (
    isRecord(data) &&
    typeof data.totalStreamHours === "number" &&
    typeof data.totalStreamSessions === "number" &&
    typeof data.avgStreamDurationMinutes === "number" &&
    optionalString(data, "range") &&
    optionalBoolean(data, "isEstimated")
  );
}

function isTimeSeriesDataPoint(item: Record<string, unknown>): boolean {
  // TimeSeriesChart：date 切字串、totalHours/sessionCount reduce 加總。
  return (
    typeof item.date === "string" &&
    typeof item.totalHours === "number" &&
    typeof item.sessionCount === "number"
  );
}

export function isTimeSeriesResponse(data: unknown): data is TimeSeriesResponse {
  return (
    isRecord(data) &&
    arrayField(data, "data", true) &&
    (data.data as Record<string, unknown>[]).every(isTimeSeriesDataPoint) &&
    optionalString(data, "range") &&
    optionalString(data, "granularity")
  );
}

function isHeatmapCell(item: Record<string, unknown>): boolean {
  // HeatmapChart：hour/dayOfWeek/value 全進算術，缺一格整圖 NaN。
  return (
    typeof item.dayOfWeek === "number" &&
    typeof item.hour === "number" &&
    typeof item.value === "number"
  );
}

export function isHeatmapResponse(data: unknown): data is HeatmapResponse {
  return (
    isRecord(data) &&
    arrayField(data, "data", true) &&
    (data.data as Record<string, unknown>[]).every(isHeatmapCell) &&
    optionalString(data, "range")
  );
}

function isSubscriptionDataPoint(item: Record<string, unknown>): boolean {
  // SubscriptionTrendChart：date.split 裸用；subsTotal/subsDelta 以
  // !== null 過濾，缺席（undefined）會混進圖表，故 number | null 必填。
  return (
    typeof item.date === "string" &&
    (typeof item.subsTotal === "number" || item.subsTotal === null) &&
    (typeof item.subsDelta === "number" || item.subsDelta === null)
  );
}

export function isSubscriptionTrendResponse(data: unknown): data is SubscriptionTrendResponse {
  return (
    isRecord(data) &&
    arrayField(data, "data", true) &&
    (data.data as Record<string, unknown>[]).every(isSubscriptionDataPoint) &&
    optionalString(data, "range") &&
    optionalBoolean(data, "hasExactData") &&
    optionalBoolean(data, "isEstimated") &&
    optionalString(data, "estimateSource") &&
    optionalNumber(data, "minDataDays") &&
    optionalNumber(data, "currentDataDays") &&
    optionalNumber(data, "availableDays")
  );
}

function isGameStatsItem(item: Record<string, unknown>): boolean {
  // GameStatsChart 只裸讀 gameName（軸）/totalHours（Bar）；
  // 其餘欄位 UI 未讀，存在才驗。ADS 一併逐筆驗（原只驗頂層陣列）。
  return (
    typeof item.gameName === "string" &&
    typeof item.totalHours === "number" &&
    optionalNumber(item, "avgViewers") &&
    optionalNumber(item, "peakViewers") &&
    optionalNumber(item, "streamCount") &&
    optionalNumber(item, "percentage")
  );
}

export function isGameStatsArray(data: unknown): data is GameStats[] {
  return isRecordArray(data) && data.every(isGameStatsItem);
}

function isPagedDataResponse(
  data: unknown,
  isItem: (item: Record<string, unknown>) => boolean
): boolean {
  return (
    isRecord(data) &&
    arrayField(data, "data", true) &&
    (data.data as Record<string, unknown>[]).every(isItem) &&
    optionalNumber(data, "total") &&
    optionalNumber(data, "page") &&
    optionalNumber(data, "limit") &&
    // ACY：totalPages 必填——VideosPagination 以
    // page >= totalPages 決定下一頁 disabled，缺值恆 false、
    // 下一頁永遠可按；後端必回此欄。
    typeof data.totalPages === "number"
  );
}

/**
 * ACY：/me videos/clips 逐筆分級（比照 viewer.ts 公開端，兩邊
 * 合約刻意拆開、欄位讀法不同，各寫小 validator 不共用）。
 * VideoCards/ClipCards 無 boundary 裸用 viewCount.toLocaleString，
 * 缺/null 整頁 throw，故 viewCount 必填 number；url 整張卡連結
 * 必填 string；video 日期 UI 讀 createdAt 必填 string
 * （publishedAt 未讀不驗）；clip duration Math.round 缺值印
 * NaNs 必填 number，createdAt UI 未讀不驗。title/duration
 * （video 字串）/twitchVideoId/twitchClipId 缺席只印空白或只當
 * key，存在才驗拒 null；thumbnailUrl 有黑底 fallback、
 * creatorName 可 null 顯示空白，皆 optionalNullableString；
 * description/language/type/embedUrl/id UI 未讀不驗。
 */
function isStreamerVideoItem(item: Record<string, unknown>): boolean {
  return (
    typeof item.url === "string" &&
    typeof item.viewCount === "number" &&
    typeof item.createdAt === "string" &&
    optionalString(item, "title") &&
    optionalString(item, "duration") &&
    optionalString(item, "twitchVideoId") &&
    optionalNullableString(item, "thumbnailUrl")
  );
}

function isStreamerClipItem(item: Record<string, unknown>): boolean {
  return (
    typeof item.url === "string" &&
    typeof item.viewCount === "number" &&
    typeof item.duration === "number" &&
    optionalString(item, "title") &&
    optionalString(item, "twitchClipId") &&
    optionalNullableString(item, "thumbnailUrl") &&
    optionalNullableString(item, "creatorName")
  );
}

export function isVideoResponse(data: unknown): data is VideoResponse {
  return isPagedDataResponse(data, isStreamerVideoItem);
}

export function isClipResponse(data: unknown): data is ClipResponse {
  return isPagedDataResponse(data, isStreamerClipItem);
}

export function isChannelSettings(data: unknown): data is ChannelSettings {
  return (
    isRecord(data) &&
    (typeof data.title === "string" || Array.isArray(data.tags)) &&
    optionalString(data, "title") &&
    optionalString(data, "gameId") &&
    optionalString(data, "gameName") &&
    optionalStringArray(data, "tags") &&
    optionalString(data, "language")
  );
}

export function isGameSearchResultArray(data: unknown): data is GameSearchResult[] {
  return isRecordArray(data);
}

export function isStreamTemplateArray(data: unknown): data is StreamTemplate[] {
  return (
    isRecordArray(data) &&
    data.every(
      (item) =>
        optionalString(item, "id") &&
        optionalString(item, "templateName") &&
        optionalNullableString(item, "title") &&
        optionalStringArray(item, "tags")
    )
  );
}

/**
 * 取得實況主在指定期間的開台統計總覽
 * @param range - 時間範圍 ('7d' | '30d' | '90d')
 * @returns 開台統計總覽
 */
export async function getStreamerSummary(
  range: "7d" | "30d" | "90d" = "30d"
): Promise<StreamerSummary> {
  return httpClient<StreamerSummary>(`/api/streamer/me/summary?range=${range}`, {
    validate: isStreamerSummary,
  });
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
    `/api/streamer/me/time-series?range=${range}&granularity=${granularity}`,
    { validate: isTimeSeriesResponse }
  );
}

/**
 * 取得實況主 Heatmap 資料
 * @param range - 時間範圍 ('7d' | '30d' | '90d')
 * @returns Heatmap 資料
 */
export async function getStreamerHeatmap(
  range: "7d" | "30d" | "90d" = "30d"
): Promise<HeatmapResponse> {
  return httpClient<HeatmapResponse>(`/api/streamer/me/heatmap?range=${range}`, {
    validate: isHeatmapResponse,
  });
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
    `/api/streamer/me/subscription-trend?range=${range}`,
    { validate: isSubscriptionTrendResponse }
  );
}

/**
 * 取得實況主遊戲/分類統計
 */
export async function getStreamerGameStats(
  range: "7d" | "30d" | "90d" = "30d"
): Promise<GameStats[]> {
  return httpClient<GameStats[]>(`/api/streamer/me/game-stats?range=${range}`, {
    validate: isGameStatsArray,
  });
}

/**
 * 取得實況主 VOD 列表
 */
export async function getStreamerVideos(page = 1, limit = 20): Promise<VideoResponse> {
  return httpClient<VideoResponse>(`/api/streamer/me/videos?page=${page}&limit=${limit}`, {
    validate: isVideoResponse,
  });
}

/**
 * 取得實況主 Clip 列表
 */
export async function getStreamerClips(page = 1, limit = 20): Promise<ClipResponse> {
  return httpClient<ClipResponse>(`/api/streamer/me/clips?page=${page}&limit=${limit}`, {
    validate: isClipResponse,
  });
}

/**
 * 頻道設定 / 模板（第 6 輪審查 VQ / ARC-6：StreamSettingsEditor 改
 * useQuery/useMutation，抓取集中在這裡）。URL 經 getApiUrl 與遷移前
 * 一致。
 *
 * ABW：設定讀寫逾時 90 秒。後端 streamer-settings 最壞路徑：
 * Helix 10 秒＋401 後 refresh 重試（TWITCH_OAUTH_TIMEOUT_MS 20 秒
 * ×3 attempts＋退避約 61.2 秒）＋重送 10 秒＝81.2 秒，留約 9 秒
 * 給 DB。原 30 秒會在 OAuth 端點慢但最終成功時假失敗，且前端
 * abort 不取消後端——使用者重試會拿舊 refresh 再刷一次，輪替
 * 模式下單純 400 標 INVALID 回 reauth，把 token 弄壞。後端
 * TWITCH_OAUTH_* 調高時須同步此值。search 與 templates（只碰
 * DB）維持 30 秒，避免 httpClient 預設 15 秒先斷。ACC：search
 * 後端取 app token 補 10 秒逾時，最壞取 token 10＋Helix 10＋
 * 401 強制換新 10＋重試 10＝40 秒超 30 秒，但 app token 無
 * 輪替傷害、useGameSearch retry:false 不疊加重試，abort 後
 * 後端完成快取 token 下次受益，故不放寬。
 */
const STREAM_SETTINGS_TIMEOUT_MS = 90_000;
const STREAM_EDITOR_AUX_TIMEOUT_MS = 30_000;

export function getStreamSettings(signal?: AbortSignal): Promise<ChannelSettings> {
  return httpClient<ChannelSettings>(getApiUrl("/api/streamer/settings"), {
    signal,
    timeout: STREAM_SETTINGS_TIMEOUT_MS,
    validate: isChannelSettings,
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
    { signal, timeout: STREAM_EDITOR_AUX_TIMEOUT_MS, validate: isGameSearchResultArray }
  );
}

export function getStreamTemplates(signal?: AbortSignal): Promise<StreamTemplate[]> {
  return httpClient<StreamTemplate[]>(getApiUrl("/api/streamer/templates"), {
    signal,
    timeout: STREAM_EDITOR_AUX_TIMEOUT_MS,
    validate: isStreamTemplateArray,
  });
}

export function createStreamTemplate(payload: CreateStreamTemplatePayload): Promise<unknown> {
  return httpClient(getApiUrl("/api/streamer/templates"), {
    method: "POST",
    body: JSON.stringify(payload),
    timeout: STREAM_EDITOR_AUX_TIMEOUT_MS,
  });
}

export function deleteStreamTemplate(id: string): Promise<unknown> {
  return httpClient(getApiUrl(`/api/streamer/templates/${id}`), {
    method: "DELETE",
    timeout: STREAM_EDITOR_AUX_TIMEOUT_MS,
  });
}
