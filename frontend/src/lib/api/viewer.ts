import { httpClient } from "./httpClient";
import {
  arrayField,
  isRecord,
  isRecordArray,
  optionalBoolean,
  optionalNullableString,
  optionalNumber,
  optionalString,
  optionalStringArray,
} from "./response-guards";
import type { components } from "./openapi-types";
import type {
  PublicVideoResponse,
  PublicClipResponse,
  GameStats as StreamerGameStats,
} from "./streamer";
// 自訂範圍日期用本地年月日格式化，避免 toISOString
// 在 UTC+8 把本地午夜轉成前一天。
function formatLocalDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export type GameStats = StreamerGameStats;

/**
 * WU（TEST-7/TYP-2 殘餘）：型別改由 openapi.yaml 產生（見 streamer.ts
 * 慣例），本檔只保留前端名稱別名。FollowedChannel 另交集 socket
 * 即時欄位（前端合併狀態、非 API 回應）；isExternal 後端必回、
 * 先前前端漏宣告，normalize 一併補上。
 */
type Schemas = components["schemas"];

export type ViewerTrendPoint = Schemas["ViewerTrendPoint"];
export type HourlyViewerStat = Schemas["HourlyViewerStat"];
export type ViewerConsentResponse = Schemas["ViewerConsentResponse"];

export type FollowedChannel = Schemas["FollowedChannel"] & {
  // Real-time update fields (for WebSocket)
  currentTitle?: string;
  currentGameName?: string;
  currentViewerCount?: number;
  currentStreamStartedAt?: string;
  // socket 推播觀眾數的時間（epoch ms），合併時防舊快取蓋回
  viewerCountAt?: number;
  // socket 推播開台/關台的時間（epoch ms），合併時防慢輪詢蓋回
  liveStatusAt?: number;
  // socket 留言增量套用的時間（epoch ms），合併時防慢輪詢蓋回
  messageCountAt?: number;
};

function toNumberOrFallback(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function toStringOrFallback(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function toOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function normalizeFollowedChannel(raw: unknown): FollowedChannel {
  const item = (raw || {}) as Record<string, unknown>;

  const id = toStringOrFallback(item.id, "");
  const channelName = toStringOrFallback(item.channelName, "");
  const displayName = toStringOrFallback(item.displayName, channelName || "Unknown");
  const avatarUrl = toStringOrFallback(item.avatarUrl, "");
  const category = toStringOrFallback(item.category, "Just Chatting");

  const totalWatchMinutes = toNumberOrFallback(
    item.totalWatchMinutes ?? item.totalWatchMin ?? item.totalWatchTimeMinutes,
    0
  );
  const messageCount = toNumberOrFallback(item.messageCount ?? item.totalMessages, 0);

  const viewerCountRaw = item.viewerCount ?? item.currentViewerCount;
  const viewerCount =
    viewerCountRaw === null || viewerCountRaw === undefined
      ? null
      : toNumberOrFallback(viewerCountRaw, 0);

  return {
    id,
    channelName,
    displayName,
    avatarUrl,
    category,
    isLive: Boolean(item.isLive),
    viewerCount,
    streamStartedAt: toOptionalString(item.streamStartedAt),
    followedAt: toOptionalString(item.followedAt),
    tags: Array.isArray(item.tags) ? (item.tags as string[]) : [],
    lastWatched: toOptionalString(item.lastWatched),
    totalWatchMinutes,
    messageCount,
    isExternal: Boolean(item.isExternal),
    currentTitle: toOptionalString(item.currentTitle) || undefined,
    currentGameName: toOptionalString(item.currentGameName) || undefined,
    currentViewerCount:
      item.currentViewerCount === undefined || item.currentViewerCount === null
        ? undefined
        : toNumberOrFallback(item.currentViewerCount, 0),
    currentStreamStartedAt: toOptionalString(item.currentStreamStartedAt) || undefined,
  };
}

export function normalizeFollowedChannelsResponse(raw: unknown): FollowedChannel[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((item) => normalizeFollowedChannel(item));
}

export type RealViewerDailyStat = Schemas["ViewerDailyStat"];
export type ChannelInfo = Schemas["ChannelInfo"];

/** 前端正規化後形狀：合約回應去掉前端不讀的 timeRange。 */
export type ViewerChannelStats = Omit<Schemas["ViewerChannelStatsResponse"], "timeRange">;

/**
 * normalize 的寬容輸入（舊快取/部分回應 fallback）：以索引存取衍生，
 * yaml 欄位改名時編譯期會爆，不手寫欄位名。
 */
type ViewerChannelStatsInput = Pick<Schemas["ViewerChannelStatsResponse"], "dailyStats"> & {
  channel?: Schemas["ViewerChannelStatsResponse"]["channel"] | null;
  summary?: Partial<Schemas["ViewerChannelStatsResponse"]["summary"]>;
};

function buildViewerChannelSummary(
  dailyStats: RealViewerDailyStat[]
): ViewerChannelStats["summary"] {
  const totalWatchHours = dailyStats.reduce((sum, s) => sum + s.watchHours, 0);
  const totalMessages = dailyStats.reduce((sum, s) => sum + s.messageCount, 0);
  const totalEmotes = dailyStats.reduce((sum, s) => sum + s.emoteCount, 0);

  const watchedDays = dailyStats.filter((s) => s.watchHours > 0);
  const sessionCount = watchedDays.length;

  const avgWatchMin =
    dailyStats.length > 0 ? Math.round((totalWatchHours * 60) / dailyStats.length) : 0;

  return {
    totalWatchHours: Math.round(totalWatchHours * 10) / 10,
    totalMessages,
    totalEmotes,
    sessionCount,
    averageWatchMinutesPerDay: avgWatchMin,
    // 後備路徑也以有觀看的日子為首末，不用補零陣列的範圍起訖
    firstWatchDate: watchedDays.length > 0 ? watchedDays[0].date : "",
    lastWatchDate: watchedDays.length > 0 ? watchedDays[watchedDays.length - 1].date : "",
  };
}

function normalizeViewerChannelStats(
  channelId: string,
  input: ViewerChannelStats | ViewerChannelStatsInput
): ViewerChannelStats {
  const dailyStats = Array.isArray(input.dailyStats) ? input.dailyStats : [];

  const receivedChannel = input.channel ?? undefined;
  const targetChannel: ChannelInfo = receivedChannel || {
    id: channelId,
    name: "unknown",
    displayName: "Loading...",
    avatarUrl: "",
    isLive: false,
    totalWatchHours: 0,
    totalMessages: 0,
    lastWatched: "",
  };

  const computedSummary = buildViewerChannelSummary(dailyStats);
  const rawSummary = input.summary;

  const summary: ViewerChannelStats["summary"] = rawSummary
    ? {
        totalWatchHours:
          typeof rawSummary.totalWatchHours === "number"
            ? rawSummary.totalWatchHours
            : computedSummary.totalWatchHours,
        totalMessages:
          typeof rawSummary.totalMessages === "number"
            ? rawSummary.totalMessages
            : computedSummary.totalMessages,
        totalEmotes:
          typeof rawSummary.totalEmotes === "number"
            ? rawSummary.totalEmotes
            : computedSummary.totalEmotes,
        sessionCount:
          typeof rawSummary.sessionCount === "number"
            ? rawSummary.sessionCount
            : computedSummary.sessionCount,
        averageWatchMinutesPerDay:
          typeof rawSummary.averageWatchMinutesPerDay === "number"
            ? rawSummary.averageWatchMinutesPerDay
            : computedSummary.averageWatchMinutesPerDay,
        firstWatchDate:
          typeof rawSummary.firstWatchDate === "string"
            ? rawSummary.firstWatchDate
            : computedSummary.firstWatchDate,
        lastWatchDate:
          typeof rawSummary.lastWatchDate === "string"
            ? rawSummary.lastWatchDate
            : computedSummary.lastWatchDate,
      }
    : computedSummary;

  return {
    channel: targetChannel,
    dailyStats,
    summary,
  };
}

export type InteractionBreakdown = Schemas["InteractionBreakdown"];
export type MessageStatsSummary = Schemas["MessageStatsSummary"];
export type MessageDailyStat = Schemas["MessageDailyStat"];
export type ViewerMessageStatsResponse = Schemas["ViewerMessageStatsResponse"];

/**
 * ZQ（TYP-4）：viewer 回應守衛。channels 非陣列以前 normalize 成 []
 * 當成功、清空頻道清單（與 getFollowedChannels 註解想避免的同一件事）；
 * 其餘端點形狀錯誤以前靜默變假零/假空或 render 爆掉。錨點欄位必驗、
 * 其餘存在才驗（子集 mock 相容）；catch→null/fallback 的端點守衛
 * 失敗走既有錯誤路徑，不新增失敗模式。
 */
export function isFollowedChannelsResponse(data: unknown): data is unknown[] {
  return Array.isArray(data);
}

export function isViewerConsentResponse(data: unknown): data is ViewerConsentResponse {
  // 後端已寫入同意才回 200；守衛寧寬，只擋形狀全錯，避免已同意卻顯示失敗。
  return (
    isRecord(data) &&
    (typeof data.viewerId === "string" || typeof data.consentedAt === "string") &&
    optionalString(data, "viewerId") &&
    optionalString(data, "consentedAt") &&
    optionalNumber(data, "consentVersion")
  );
}

/**
 * ACV：dailyStats 逐筆分級。date 必填 string 是頻道頁 useMemo 裸
 * stat.date.slice(5) 與 normalize computedSummary.firstWatchDate
 * （卡片再 .slice）的安全前提，數字/缺/null 皆整頁 throw（探針
 * 實測）；watchHours 必填 number，字串會讓 summary reduce 變字串
 * 串接假值、缺失 NaN 且趨勢圖靜默斷線。messageCount/emoteCount
 * 圖表未讀、只在 summary 缺失時進 reduce，存在才驗（與 Claude
 * 辯論共識：必填會把 summary 齊全的正常頁變整頁錯誤；兩者與
 * summary 同缺時卡片 NaN 為殘餘）。
 */
function isDailyStatArray(data: unknown): boolean {
  return (
    isRecordArray(data) &&
    data.every(
      (item) =>
        typeof item.date === "string" &&
        typeof item.watchHours === "number" &&
        optionalNumber(item, "messageCount") &&
        optionalNumber(item, "emoteCount")
    )
  );
}

/**
 * ACV：channel 整包直通 normalize，displayName/name 物件會讓
 * React child throw、avatarUrl 物件進 next/image src、isLive
 * 字串 "false" 亮 LIVE／0 印出 0，皆存在才驗；avatarUrl null
 * 有 buildAvatarUrl fallback 放行。channel 缺/null 走 normalize
 * fallback，維持放行。
 */
function isChannelInfoShape(channel: unknown): boolean {
  return (
    channel === undefined ||
    channel === null ||
    (isRecord(channel) &&
      optionalString(channel, "displayName") &&
      optionalString(channel, "name") &&
      optionalNullableString(channel, "avatarUrl") &&
      optionalBoolean(channel, "isLive"))
  );
}

export function isViewerChannelStatsResponse(
  data: unknown
): data is Schemas["ViewerChannelStatsResponse"] {
  return (
    isRecord(data) &&
    isDailyStatArray(data.dailyStats) &&
    isChannelInfoShape(data.channel) &&
    (data.summary === undefined || isRecord(data.summary))
  );
}

export function isPrivacySettingsResponse(
  data: unknown
): data is Schemas["PrivacySettingsResponse"] {
  return (
    isRecord(data) &&
    typeof data.pauseCollection === "boolean" &&
    optionalNullableString(data, "consentGivenAt")
  );
}

export function isPrivacySettingsUpdateResponse(
  data: unknown
): data is Schemas["PrivacySettingsUpdateResponse"] {
  return (
    isRecord(data) &&
    optionalBoolean(data, "success") &&
    optionalString(data, "message") &&
    optionalBoolean(data, "pauseCollection") &&
    (data.success !== undefined || data.pauseCollection !== undefined)
  );
}

export function isDataSummaryResponse(data: unknown): data is Schemas["DataSummaryResponse"] {
  return (
    isRecord(data) &&
    (typeof data.totalMessages === "number" || typeof data.channelCount === "number") &&
    optionalNumber(data, "totalMessages") &&
    optionalNumber(data, "totalAggregations") &&
    optionalNumber(data, "channelCount") &&
    (data.dateRange === undefined || isRecord(data.dateRange))
  );
}

export function isListenChannelsResponse(data: unknown): data is Schemas["ListenChannelsResponse"] {
  return (
    isRecord(data) &&
    optionalBoolean(data, "success") &&
    optionalString(data, "message") &&
    optionalStringArray(data, "listening") &&
    (data.success !== undefined || data.listening !== undefined)
  );
}

function isPublicPagedResponse(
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
    optionalNumber(data, "totalPages")
  );
}

/**
 * ACY：公開 videos/clips 逐筆分級。ChannelVideosSection 無
 * boundary，viewCount 缺/null 裸 toLocaleString 整頁 throw
 * （探針實測），故 viewCount 必填 number；日期缺/物件印
 * Invalid Date 假值，publishedAt/createdAt 必填 string（壞字串
 * 由呈現層 formatDateOrDash 擋、守衛不加 Date.parse，ADJ 共識）；
 * clip duration 缺/物件 Math.round
 * 印 NaNs，必填 number。url 缺席不 throw，但整張卡就是連結、
 * 會靜默變點不動的卡，必填 string（分級字面唯一例外）。
 * title/video duration 缺席只印空白、twitchVideoId/twitchClipId
 * 只當 key，存在才驗（物件 child 仍 throw，拒 null）；
 * thumbnailUrl 有 noThumbnail fallback，optionalNullableString
 * （數字 truthy 時 .replace throw）；id/creatorName UI 未讀不驗。
 * 守衛失敗只讓該區塊顯示錯誤加重試，不是整頁錯誤。
 */
function isPublicVideoItem(item: Record<string, unknown>): boolean {
  return (
    typeof item.url === "string" &&
    typeof item.viewCount === "number" &&
    typeof item.publishedAt === "string" &&
    optionalString(item, "title") &&
    optionalString(item, "duration") &&
    optionalString(item, "twitchVideoId") &&
    optionalNullableString(item, "thumbnailUrl")
  );
}

function isPublicClipItem(item: Record<string, unknown>): boolean {
  return (
    typeof item.url === "string" &&
    typeof item.viewCount === "number" &&
    typeof item.createdAt === "string" &&
    typeof item.duration === "number" &&
    optionalString(item, "title") &&
    optionalString(item, "twitchClipId") &&
    optionalNullableString(item, "thumbnailUrl")
  );
}

export function isPublicVideoResponse(data: unknown): data is PublicVideoResponse {
  return isPublicPagedResponse(data, isPublicVideoItem);
}

export function isPublicClipResponse(data: unknown): data is PublicClipResponse {
  return isPublicPagedResponse(data, isPublicClipItem);
}

export function isHourlyViewerStatArray(data: unknown): data is HourlyViewerStat[] {
  return isRecordArray(data);
}

/**
 * ACV：messageStats 存在時 ChannelChatSection 無 boundary 直接
 * MessageStatsSummary，summary 缺失即 summary.totalMessages 整頁
 * throw，故 summary 必填 record、totalMessages/avgMessagesPerStream
 * 裸 toLocaleString 必填 number；mostActiveDate 物件 child throw、
 * lastMessageAt 物件變 Invalid Date，皆 optionalNullableString
 * （null 合法）；mostActiveDateCount 模板字串不 throw，存在才驗。
 * ACY：interactionBreakdown 驗容器不驗欄位（比照 gameStats）——
 * 合約是物件，陣列放行會讓圖表欄位全 undefined、假顯示無資料
 * 且 boundary 接不到；缺/null 子集放行（圖表 throw 由 boundary
 * 接）。e2e mock 已改合約物件形狀並以 satisfies 鎖住。
 */
function isMessageStatsShape(messageStats: unknown): boolean {
  if (messageStats === undefined || messageStats === null) return true;
  if (!isRecord(messageStats)) return false;
  const summary = messageStats.summary;
  return (
    isRecord(summary) &&
    typeof summary.totalMessages === "number" &&
    typeof summary.avgMessagesPerStream === "number" &&
    optionalNullableString(summary, "mostActiveDate") &&
    optionalNullableString(summary, "lastMessageAt") &&
    optionalNumber(summary, "mostActiveDateCount") &&
    // ACK：dailyBreakdown 存在時必須是物件陣列。只驗 isRecord 時
    // 非陣列（{}、"abc"、{length:1}）放行，MessageTrendChart 同步
    // 只看 length、等 SafeResponsiveContainer 尺寸到達後 recharts
    // 才 throw（實測 chartData.slice/data.map is not a function），
    // 輪詢每輪 reset 都先收錯誤卡再延遲重掛、alert 重播。擋下後
    // 整包 channel-detail 判失敗，與 dailyStats 現行做法一致。
    arrayField(messageStats, "dailyBreakdown") &&
    (messageStats.interactionBreakdown === undefined ||
      messageStats.interactionBreakdown === null ||
      isRecord(messageStats.interactionBreakdown))
  );
}

/**
 * ACV：viewerTrends 不全在 boundary 內——DaySessionsDialog 在
 * boundary 外裸用 avgViewers/peakViewers.toLocaleString、
 * durationHours.toFixed、title/category child，缺值要等使用者
 * 點開多場次日子才整頁 throw；date 另是圖表 slice/localeCompare
 * 前提。故 date 與三數值必填，title/category/sessionId 存在才驗。
 */
function isViewerTrendArray(data: unknown): boolean {
  return (
    isRecordArray(data) &&
    data.every(
      (item) =>
        typeof item.date === "string" &&
        typeof item.avgViewers === "number" &&
        typeof item.peakViewers === "number" &&
        typeof item.durationHours === "number" &&
        optionalString(item, "title") &&
        optionalString(item, "category") &&
        optionalString(item, "sessionId")
    )
  );
}

export function isChannelDetailResponse(data: unknown): data is Schemas["ChannelDetailResponse"] {
  if (!isRecord(data)) return false;
  const channelStats = data.channelStats;
  return (
    (channelStats === null ||
      (isRecord(channelStats) &&
        isDailyStatArray(channelStats.dailyStats) &&
        isChannelInfoShape(channelStats.channel))) &&
    isMessageStatsShape(data.messageStats) &&
    // gameStats 只進 boundary 內 GameStatsChart，逐筆不驗（殘餘）。
    (data.gameStats === undefined || data.gameStats === null || isRecordArray(data.gameStats)) &&
    (data.viewerTrends === undefined ||
      data.viewerTrends === null ||
      isViewerTrendArray(data.viewerTrends)) &&
    // AES（#66）：partialFailures optional（舊快取缺欄位容忍），
    // 有值時須為已知區塊字串陣列，否則整包判失敗不顯示假提示。
    (data.partialFailures === undefined ||
      (Array.isArray(data.partialFailures) &&
        data.partialFailures.every(
          (v) => v === "messageStats" || v === "gameStats" || v === "viewerTrends"
        )))
  );
}

// ========== API Functions ==========

export async function getFollowedChannels(): Promise<FollowedChannel[]> {
  // 錯誤要拋給 React Query，保留舊資料並重試；
  // 回 [] 會被當成功，暫時性錯誤就把頻道清單清空。
  const response = await httpClient<unknown>("/api/viewer/channels", {
    validate: isFollowedChannelsResponse,
  });
  return normalizeFollowedChannelsResponse(response);
}

export const viewerApi = {
  async submitConsent(consented: boolean, consentVersion = 1): Promise<ViewerConsentResponse> {
    return httpClient<ViewerConsentResponse>("/api/viewer/consent", {
      method: "POST",
      body: JSON.stringify({ consented, consentVersion }),
      validate: isViewerConsentResponse,
    });
  },

  async getFollowedChannels(): Promise<FollowedChannel[]> {
    // 由 React Query 負責快取，避免多層快取造成直播狀態不同步
    return getFollowedChannels();
  },

  /**
   * 取得特定頻道的統計資料
   */
  async getChannelStats(channelId: string, days = 30): Promise<ViewerChannelStats | null> {
    let response: ViewerChannelStatsInput | null = null;

    try {
      // P1 Perf: 直接查詢後端，後端現在會回傳 channel 資訊，無需先拉取 getFollowedChannels
      response = await httpClient<Schemas["ViewerChannelStatsResponse"]>(
        `/api/viewer/stats/${channelId}?days=${days}`,
        { validate: isViewerChannelStatsResponse }
      );
    } catch (err) {
      console.warn("Failed to fetch real stats", err);
      // 如果失敗，我們可能需要 fallback，但這通常意味著後端掛了
    }

    // 與 BFF 路徑一致，優先使用後端以原始 watchSeconds 算的
    // summary；後端沒給時才退回由補零每日陣列推算。
    return normalizeViewerChannelStats(channelId, response ?? { dailyStats: [] });
  },

  /**
   * 取得頻道的留言互動統計
   */
  // ============ Privacy Control APIs ============

  async getPrivacySettings(): Promise<Schemas["PrivacySettingsResponse"] | null> {
    try {
      return await httpClient<Schemas["PrivacySettingsResponse"]>("/api/viewer/privacy/settings", {
        validate: isPrivacySettingsResponse,
      });
    } catch (err) {
      console.warn("Failed to fetch privacy settings", err);
      return null;
    }
  },

  async updatePrivacySettings(
    pauseCollection: boolean
  ): Promise<Schemas["PrivacySettingsUpdateResponse"] | null> {
    try {
      return await httpClient<Schemas["PrivacySettingsUpdateResponse"]>(
        "/api/viewer/privacy/settings",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pauseCollection }),
          validate: isPrivacySettingsUpdateResponse,
        }
      );
    } catch (err) {
      console.warn("Failed to update privacy settings", err);
      return null;
    }
  },

  async getDataSummary(): Promise<Schemas["DataSummaryResponse"] | null> {
    try {
      return await httpClient<Schemas["DataSummaryResponse"]>("/api/viewer/privacy/data-summary", {
        validate: isDataSummaryResponse,
      });
    } catch (err) {
      console.warn("Failed to fetch data summary", err);
      return null;
    }
  },

  async setListenChannels(
    channels: Array<{ channelName: string; isLive: boolean }>
  ): Promise<Schemas["ListenChannelsResponse"] | null> {
    try {
      return await httpClient<Schemas["ListenChannelsResponse"]>("/api/viewer/listen-channels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channels }),
        // 後端依序 JOIN（Twitch 約 20 個/11 秒、單頻道
        // 上限 15 秒），httpClient 預設 15 秒會先中止並觸發重送；90 秒
        // 涵蓋後端上限 80 個頻道的排隊時間。
        timeout: 90_000,
        validate: isListenChannelsResponse,
      });
    } catch (err) {
      console.warn("Failed to set listen channels", err);
      return null;
    }
  },

  /**
   * 取得頻道的 VOD 列表 (公開)
   */
  async getChannelVideos(channelId: string, page = 1, limit = 6): Promise<PublicVideoResponse> {
    try {
      return await httpClient<PublicVideoResponse>(
        `/api/streamer/${channelId}/videos?page=${page}&limit=${limit}`,
        { validate: isPublicVideoResponse }
      );
    } catch (err) {
      // 拋錯，讓元件顯示錯誤與重試；回 null 會誤顯示「無資料」
      console.warn("Failed to fetch videos", err);
      throw err;
    }
  },

  /**
   * 取得頻道的 Clip 列表 (公開)
   */
  async getChannelClips(channelId: string, page = 1, limit = 6): Promise<PublicClipResponse> {
    try {
      return await httpClient<PublicClipResponse>(
        `/api/streamer/${channelId}/clips?page=${page}&limit=${limit}`,
        { validate: isPublicClipResponse }
      );
    } catch (err) {
      // 拋錯，讓元件顯示錯誤與重試；回 null 會誤顯示「無資料」
      console.warn("Failed to fetch clips", err);
      throw err;
    }
  },

  /**
   * 取得頻道的遊戲統計 (公開)
   */
  /**
   * 取得頻道的觀眾人數趨勢 (公開)
   */
  /**
   * 取得特定直播的小時觀眾分佈 (公開)
   */
  async getChannelStreamHourlyStats(
    channelId: string,
    target: { sessionId?: string | null; date?: string | null }
  ): Promise<HourlyViewerStat[] | null> {
    // 優先以 sessionId 精準指定場次（同日多場也正確）；
    // date 只作為舊快取資料（沒有 sessionId）的相容退路。
    const params = new URLSearchParams();
    if (target.sessionId) {
      params.set("sessionId", target.sessionId);
    } else if (target.date) {
      params.set("date", target.date);
    } else {
      return null;
    }
    try {
      return await httpClient<HourlyViewerStat[]>(
        `/api/streamer/${channelId}/stream-hourly?${params.toString()}`,
        { validate: isHourlyViewerStatArray }
      );
    } catch (err) {
      // 拋錯，讓對話框顯示錯誤與重試；回 null 會誤顯示「無資料」
      console.warn("Failed to fetch stream hourly stats", err);
      throw err;
    }
  },

  /**
   * P0 BFF Endpoint: 一次取得詳細頁所有資料
   * 包含：channelStats + messageStats + gameStats + viewerTrends
   */
  async getChannelDetailAll(
    channelId: string,
    days = 30,
    customRange?: { startDate: Date; endDate: Date } | null
  ): Promise<{
    channelStats: ViewerChannelStats | null;
    messageStats: ViewerMessageStatsResponse | null;
    gameStats: GameStats[] | null;
    viewerTrends: ViewerTrendPoint[] | null;
    partialFailures?: ("messageStats" | "gameStats" | "viewerTrends")[];
  } | null> {
    try {
      const response = await httpClient<Schemas["ChannelDetailResponse"]>(
        `/api/viewer/channel-detail/${channelId}?days=${days}${
          customRange
            ? `&startDate=${formatLocalDate(customRange.startDate)}&endDate=${formatLocalDate(customRange.endDate)}`
            : ""
        }`,
        { validate: isChannelDetailResponse }
      );

      const channelStats = response.channelStats
        ? normalizeViewerChannelStats(channelId, response.channelStats)
        : null;

      return {
        ...response,
        channelStats,
      };
    } catch (err) {
      // 同上，拋錯讓 React Query 顯示錯誤/保留舊資料，
      // 回 null 會誤顯示「無資料」。
      console.warn("Failed to fetch channel detail", err);
      throw err;
    }
  },
};
