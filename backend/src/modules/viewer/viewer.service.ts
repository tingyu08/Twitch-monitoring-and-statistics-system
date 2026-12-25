import { Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma";
import { logger } from "../../utils/logger";
import { lockViewerEligible } from "../../utils/viewer-eligibility";
import { lockViewerWrites } from "../../utils/viewer-write-lock";
import { hashLogId } from "../../utils/log-hash";
import { invalidateViewerAuthSnapshot } from "../../services/viewer-auth-snapshot.service";

async function getOrSetWithOptionalTags<T>(
  key: string,
  factory: () => Promise<T>,
  ttl: number,
  tags: string[],
  options: CacheSetOptions = {}
): Promise<T> {
  const tagged = (
    cacheManager as unknown as {
      getOrSetWithTags?: (
        cacheKey: string,
        cacheFactory: () => Promise<T>,
        cacheTtl?: number,
        cacheTags?: string[],
        cacheOptions?: CacheSetOptions
      ) => Promise<T>;
    }
  ).getOrSetWithTags;

  if (typeof tagged === "function") {
    return tagged.call(cacheManager, key, factory, ttl, tags, options);
  }

  return cacheManager.getOrSet(key, factory, ttl, options);
}
import { cacheManager, CacheTTL, getAdaptiveTTL } from "../../utils/cache-manager";
import type { CacheSetOptions } from "../../utils/cache-manager";
import { CacheKeys, CacheTags, MAX_STATS_RANGE_DAYS } from "../../constants";
import { ChannelSource, PrivacyAuditAction } from "../../types/db-values";

// P2 Note: GroupByStatResult 保留供未來 groupBy 查詢使用
// interface GroupByStatResult {
//   channelId: string;
//   _sum: { watchSeconds: number | null; messageCount: number | null };
//   _max: { date: Date | null };
// }

interface FollowedChannelResult {
  id: string;
  channelName: string;
  displayName: string;
  avatarUrl: string;
  category: string;
  isLive: boolean;
  viewerCount: number | null;
  streamStartedAt: string | null;
  followedAt: string | null;
  tags: string[];
  lastWatched: string | null;
  totalWatchMinutes: number;
  messageCount: number;
  isExternal: boolean;
}

interface ViewerChannelSummaryRow {
  viewerId: string;
  channelId: string;
  twitchChannelId: string | null;
  channelName: string;
  displayName: string;
  avatarUrl: string;
  category: string | null;
  isLive: number | boolean;
  viewerCount: number | null;
  streamStartedAt: string | Date | null;
  lastWatched: string | Date | null;
  totalWatchMin: number;
  messageCount: number;
  isExternal: number | boolean;
  followedAt: string | Date | null;
  updatedAt: string | Date;
}

interface SummaryChannelSnapshot {
  channelId: string;
  isLive: boolean;
  viewerCount: number;
  streamStartedAt: Date | null;
  category: string;
}

const IN_QUERY_CHUNK_SIZE = 100;
const SUMMARY_WRITE_CHUNK_SIZE = 50;
const pendingSummarySyncs = new Map<string, Promise<void>>();
// 活躍觀眾的頻道列表快取幾乎每次輪詢都被清，每次未命中都觸發背景 sync。
// 改為每位觀眾 5 分鐘最多 sync 一次（本機 Map 時間戳；多實例下各自節流即可，sync 為冪等）。
const SUMMARY_SYNC_THROTTLE_MS = 5 * 60 * 1000;
const SUMMARY_SYNC_THROTTLE_PRUNE_SIZE = 10_000;
const lastSummarySyncAt = new Map<string, number>();

export function resetSummarySyncThrottleForTests(): void {
  lastSummarySyncAt.clear();
}

interface PersistableSummaryRow {
  channelId: string;
  channelName: string;
  displayName: string;
  avatarUrl: string;
  category: string | null;
  isLive: boolean;
  viewerCount: number | null;
  streamStartedAt: string | Date | null;
  lastWatched: string | Date | null;
  totalWatchMin: number;
  messageCount: number;
  isExternal: boolean;
  followedAt: string | Date | null;
}

export interface ViewerDailyStat {
  date: string;
  watchHours: number;
  messageCount: number;
  emoteCount: number;
}

export interface ViewerChannelInfo {
  id: string;
  name: string;
  displayName: string;
  avatarUrl: string;
  isLive: boolean;
  totalWatchHours: number;
  totalMessages: number;
  lastWatched: string;
}

export interface FollowedChannel {
  id: string;
  channelName: string;
  displayName: string;
  avatarUrl: string;
  category: string;
  isLive: boolean;
  viewerCount: number | null;
  streamStartedAt: string | null;
  followedAt: string | null;
  tags: string[];
  lastWatched: string | null;
  totalWatchMinutes: number;
  messageCount: number;
  isExternal: boolean;
}

export interface ViewerChannelStatsResponse {
  dailyStats: ViewerDailyStat[];
  timeRange: {
    startDate: string;
    endDate: string;
    days: number;
  };
  channel?: ViewerChannelInfo | null;
  // 以原始 watchSeconds 計算的摘要（見 getChannelStats）
  summary: ViewerChannelStatsSummary;
}

export interface ViewerChannelStatsSummary {
  totalWatchHours: number;
  totalMessages: number;
  totalEmotes: number;
  /** 範圍內 watchSeconds > 0 的天數 */
  sessionCount: number;
  averageWatchMinutesPerDay: number;
  /** 範圍內第一個有觀看的日期（YYYY-MM-DD），無資料為空字串 */
  firstWatchDate: string;
  lastWatchDate: string;
}

/**
 * 記錄觀看者同意條款
 */
export async function recordConsent(viewerId: string, version: number = 1) {
  // 同意與稽核同 tx
  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.viewer.update({
      where: { id: viewerId },
      data: { consentedAt: new Date(), consentVersion: version },
    });
    await tx.privacyAuditLog.create({
      data: {
        viewerId,
        action: PrivacyAuditAction.CONSENT_RECORDED,
        details: JSON.stringify({ consentVersion: version }),
      },
    });
    return row;
  });
  // getMe 讀 auth snapshot 快取，不失效會回舊的 consentedAt
  invalidateViewerAuthSnapshot(viewerId, updated.twitchUserId);
  // 未同意者的訊息 lookup sentinel 拉長到 10 分鐘，同意後
  // 要立刻失效，否則同意後 10 分鐘內的訊息都被丟掉。直接刪 key（格式集中在
  // constants.CacheKeys.viewerLookup），與 auth.service 相同，
  // 不 import repository 以免拉進訊息管線的依賴。
  cacheManager.delete(CacheKeys.viewerLookup(updated.twitchUserId));
  return updated;
}

interface ChannelStatsRange {
  queryStartDate: Date;
  queryEndDate: Date;
  actualDays: number;
  cacheKey: string;
}

function resolveChannelStatsRange(
  viewerId: string,
  channelId: string,
  days: number,
  customStartDate?: Date,
  customEndDate?: Date
): ChannelStatsRange {
  // 複製一份再算，避免改到呼叫端傳進來的 Date 物件
  const queryEndDate = new Date(customEndDate || new Date());
  // 預設起日從 queryEndDate 往回推（不要用「現在」的年月
  // 配 endDate 的日，跨月會算錯），且用 UTC 日期運算。
  const queryStartDate = customStartDate
    ? new Date(customStartDate)
    : new Date(new Date(queryEndDate).setUTCDate(queryEndDate.getUTCDate() - days));

  // 自訂範圍先正規化到 UTC 午夜：daily 統計的 date 都是 UTC 午夜，帶時間的
  // ISO 字串（例如 2026-01-01T12:00Z）若不先正規化，會跟同一個 key 對到
  // 不同的查詢結果（start 12:00 會排除 1/1 那列）。
  const hasCustomRange = Boolean(customStartDate || customEndDate);
  if (hasCustomRange) {
    queryStartDate.setUTCHours(0, 0, 0, 0);
    queryEndDate.setUTCHours(0, 0, 0, 0);
  } else {
    // 滾動視窗也要正規化到 UTC 午夜。舊寫法 start 保留
    // 現在時刻，daily 列（UTC 午夜）第一天被 date >= start 排除，再被
    // 補空迴圈以 0 補回，days=30 變 31 點且第一天固定 0、總量少一天。
    queryEndDate.setUTCHours(0, 0, 0, 0);
    queryStartDate.setTime(queryEndDate.getTime() - (days - 1) * 86400000);
  }

  // 計算實際天數差異（滾動視窗固定為 days 天）
  const actualDays = hasCustomRange
    ? Math.ceil((queryEndDate.getTime() - queryStartDate.getTime()) / (1000 * 60 * 60 * 24)) + 1 // 含首尾
    : days;

  // 防線——controller 已擋 400，但 service 也可能被其他
  // 呼叫者直接呼叫；範圍過大時逐日填補迴圈會產生數百萬筆物件，
  // 並寫進快取。
  // 用 throw 不用 clamp：靜默 clamp 會讓呼叫者拿到以為是全範圍、實際只有
  // 365 天的資料。位置在 getOrSet 之前，避免超大結果進快取。
  if ((queryEndDate.getTime() - queryStartDate.getTime()) / 86400000 > MAX_STATS_RANGE_DAYS) {
    throw new RangeError(`Date range must not exceed ${MAX_STATS_RANGE_DAYS} days`);
  }

  // 快取鍵（包含 viewerId, channelId, days）
  // 自訂範圍要放起訖日，否則 1/1–1/31 與 3/1–3/31
  // 同天數會撞到同一個 key；預設滾動窗口維持 ${days}d，否則每次都 miss。
  const cacheKey = hasCustomRange
    ? `viewer:${viewerId}:channel:${channelId}:stats:custom:${queryStartDate
        .toISOString()
        .slice(0, 10)}:${queryEndDate.toISOString().slice(0, 10)}`
    : `viewer:${viewerId}:channel:${channelId}:stats:${actualDays}d`;

  return { queryStartDate, queryEndDate, actualDays, cacheKey };
}

type DailyStatAggregate = Map<
  string,
  { watchSeconds: number; messageCount: number; emoteCount: number }
>;

function aggregateStatsByDate(
  stats: Array<{ date: Date; watchSeconds: number; messageCount: number; emoteCount: number }>
): DailyStatAggregate {
  const statsMap: DailyStatAggregate = new Map();
  for (const stat of stats) {
    const dateKey = stat.date.toISOString().split("T")[0];
    const existing = statsMap.get(dateKey) || {
      watchSeconds: 0,
      messageCount: 0,
      emoteCount: 0,
    };
    statsMap.set(dateKey, {
      watchSeconds: existing.watchSeconds + stat.watchSeconds,
      messageCount: existing.messageCount + stat.messageCount,
      emoteCount: existing.emoteCount + stat.emoteCount,
    });
  }
  return statsMap;
}

function buildDailySeries(
  statsMap: DailyStatAggregate,
  queryStartDate: Date,
  queryEndDate: Date
): ViewerDailyStat[] {
  // 填補從 queryStartDate 到 queryEndDate 之間所有日期
  const dailyStats: ViewerDailyStat[] = [];
  // 1 順手修：queryStartDate 已是 UTC 午夜，迴圈卻用本地時間
  // setHours/setDate；伺服器 TZ 不是 UTC 時起點會被拉到前一天、
  // 整串錯位一天。
  const cursor = new Date(queryStartDate);
  cursor.setUTCHours(0, 0, 0, 0);
  const end = new Date(queryEndDate);
  end.setUTCHours(23, 59, 59, 999);
  while (cursor <= end) {
    const dateKey = cursor.toISOString().split("T")[0];
    const existing = statsMap.get(dateKey);
    dailyStats.push({
      date: dateKey,
      watchHours: Math.round((((existing?.watchSeconds ?? 0) as number) / 3600) * 10) / 10,
      messageCount: existing?.messageCount ?? 0,
      emoteCount: existing?.emoteCount ?? 0,
    });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dailyStats;
}

function buildStatsSummary(
  statsMap: DailyStatAggregate,
  dailyStats: ViewerDailyStat[],
  totalMessages: number
): ViewerChannelStatsSummary {
  // 摘要改用原始 watchSeconds 計算。前端舊做法以補零後的
  // 每日陣列推算：首次/最後觀看日永遠是範圍起訖、總時數是逐日四捨五入後
  // 累加（誤差累積）、未滿 3 分鐘（四捨五入成 0.0h）的觀看日不計次。
  let totalWatchSeconds = 0;
  let totalEmotes = 0;
  let sessionCount = 0;
  let firstWatchDate = "";
  let lastWatchDate = "";
  for (const [dateKey, s] of statsMap) {
    totalWatchSeconds += s.watchSeconds;
    totalEmotes += s.emoteCount;
    if (s.watchSeconds > 0) {
      sessionCount += 1;
      // statsMap 依 date asc 插入，第一個/最後一個即最早/最晚
      if (!firstWatchDate) firstWatchDate = dateKey;
      lastWatchDate = dateKey;
    }
  }
  return {
    totalWatchHours: Math.round((totalWatchSeconds / 3600) * 10) / 10,
    totalMessages,
    totalEmotes,
    sessionCount,
    averageWatchMinutesPerDay:
      dailyStats.length > 0 ? Math.round(totalWatchSeconds / 60 / dailyStats.length) : 0,
    firstWatchDate,
    lastWatchDate,
  };
}

async function loadChannelStats(
  viewerId: string,
  channelId: string,
  range: ChannelStatsRange
): Promise<ViewerChannelStatsResponse> {
  const { queryStartDate, queryEndDate, actualDays } = range;
  // 1. 併發查詢: 統計數據 + 頻道資訊
  const [stats, channelInfo] = await Promise.all([
    prisma.viewerChannelDailyStat.findMany({
      where: {
        viewerId,
        channelId,
        date: {
          gte: queryStartDate,
          lte: queryEndDate,
        },
      },
      orderBy: {
        date: "asc",
      },
    }),
    prisma.channel.findUnique({
      where: { id: channelId },
      include: {
        streamer: {
          select: {
            displayName: true,
            avatarUrl: true,
          },
        },
      },
    }),
  ]);

  // 轉換為前端友好的格式，並填補缺失日期（確保圖表完整顯示所有天）
  const statsMap = aggregateStatsByDate(stats);
  const dailyStats = buildDailySeries(statsMap, queryStartDate, queryEndDate);

  // 構建頻道基本資訊（逐日四捨五入累加，與摘要的原始秒數算法不同，不可合併）
  const totalWatchHours = dailyStats.reduce(
    (sum: number, s: { watchHours: number }) => sum + s.watchHours,
    0
  );
  const totalMessages = dailyStats.reduce(
    (sum: number, s: { messageCount: number }) => sum + s.messageCount,
    0
  );
  const summary = buildStatsSummary(statsMap, dailyStats, totalMessages);

  // 如果找不到頻道，使用 fallback（明確 null，shouldCache 據此不寫快取）
  const channelDisplay: ViewerChannelInfo | null = channelInfo
    ? {
        id: channelInfo.id,
        name: channelInfo.channelName,
        displayName: channelInfo.streamer?.displayName || channelInfo.channelName,
        avatarUrl: channelInfo.streamer?.avatarUrl || "",
        isLive: channelInfo.isLive,
        totalWatchHours,
        totalMessages,
        lastWatched:
          stats.length > 0 ? stats[stats.length - 1].date.toISOString().split("T")[0] : "",
      }
    : null;

  return {
    dailyStats,
    timeRange: {
      startDate: queryStartDate.toISOString().split("T")[0],
      endDate: queryEndDate.toISOString().split("T")[0],
      days: actualDays,
    },
    channel: channelDisplay,
    summary,
  };
}

/**
 * 獲取觀看者對特定頻道的統計數據（帶快取）
 */
export async function getChannelStats(
  viewerId: string,
  channelId: string,
  days: number = 30,
  customStartDate?: Date,
  customEndDate?: Date
): Promise<ViewerChannelStatsResponse> {
  const range = resolveChannelStatsRange(viewerId, channelId, days, customStartDate, customEndDate);

  // 使用適應性 TTL 快取
  const ttl = getAdaptiveTTL(CacheTTL.SHORT, cacheManager);
  return getOrSetWithOptionalTags(
    range.cacheKey,
    () => loadChannelStats(viewerId, channelId, range),
    ttl,
    [`viewer:${viewerId}`, `channel:${channelId}`, CacheTags.VIEWER_STATS],
    // 頻道不存在（channel === null）時不寫快取與 tag，
    // 由 controller 回 404；否則任意 channelId 都會留下一筆假零資料快取。
    {
      shouldCache: (value) => (value as ViewerChannelStatsResponse | null)?.channel !== null,
    }
  );
}

/**
 * 獲取觀看者追蹤的所有頻道 (合併自 Twitch Follows 和 觀看歷史)
 */
export async function getFollowedChannels(viewerId: string): Promise<FollowedChannel[]> {
  const cacheKey = `viewer:${viewerId}:channels_list`;

  // P1 Fix: 使用後端快取 + 物化摘要表避免昂貴查詢
  const ttl = getAdaptiveTTL(CacheTTL.MEDIUM, cacheManager);
  return getOrSetWithOptionalTags(
    cacheKey,
    async () => {
      const startTime = Date.now();

      try {
        const summaryRows = await fetchSummaryRows(viewerId);

        if (summaryRows.length > 0) {
          // 請求路徑不再同步打 Helix 校正直播狀態並改寫全體觀眾 summary 列
          // （會觸發大範圍寫入與快取近乎每分鐘被清）。直播狀態以 channels 表為準：
          // update-live-status job 每分鐘維護，fetchSummaryRows 已 COALESCE(c.*, vcs.*)，
          // 新鮮度上限為 job 週期 + 本快取 TTL，與先前（快取命中時同樣不校正）一致。
          const mapped = mapSummaryRowsToFollowedChannels(summaryRows);
          const sorted = sortFollowedChannels(mapped);

          // 背景同步 summary 表的 messageCount/totalWatchMin，避免 LEFT JOIN 失效時顯示舊值
          void scheduleSummaryStatsSync(viewerId);

          const totalTime = Date.now() - startTime;
          logger.debug(
            "ViewerService",
            `getFollowedChannels 已由摘要表回應，耗時 ${totalTime}ms（共 ${sorted.length} 個頻道）`
          );
          return sorted;
        }

        const snapshotAt = new Date();
        const computed = await buildFollowedChannelsFromSource(viewerId);
        // persistSummaryRows 改為往外丟錯，降級路徑在此吞掉，
        // 寫入失敗仍回傳即時計算結果（錯誤已在 persistSummaryRows 記 warn）。
        await persistSummaryRows(viewerId, computed, snapshotAt).catch((): void => undefined);

        const sorted = sortFollowedChannels(computed);
        const totalTime = Date.now() - startTime;
        logger.debug(
          "ViewerService",
          `getFollowedChannels 已重建摘要，耗時 ${totalTime}ms（共 ${sorted.length} 個頻道）`
        );
        return sorted;
      } catch (error) {
        logger.error("ViewerService", "取得追蹤頻道列表失敗", error);
        throw error;
      }
    },
    ttl, // 適應性 TTL（根據記憶體壓力從 30 秒到 3 分鐘）
    [`viewer:${viewerId}`, CacheTags.VIEWER_CHANNELS]
  );
}

function compareFollowedThenName(a: FollowedChannel, b: FollowedChannel): number {
  const aFollowed = a.followedAt ? new Date(a.followedAt).getTime() : 0;
  const bFollowed = b.followedAt ? new Date(b.followedAt).getTime() : 0;
  if (aFollowed !== bFollowed) {
    return bFollowed - aFollowed;
  }
  const displayCompare = a.displayName.localeCompare(b.displayName, "zh-Hant");
  if (displayCompare !== 0) {
    return displayCompare;
  }
  return a.id.localeCompare(b.id);
}

function compareLiveChannels(a: FollowedChannel, b: FollowedChannel): number {
  const aStarted = a.streamStartedAt ? new Date(a.streamStartedAt).getTime() : 0;
  const bStarted = b.streamStartedAt ? new Date(b.streamStartedAt).getTime() : 0;
  if (aStarted !== bStarted) {
    return bStarted - aStarted;
  }
  return compareFollowedThenName(a, b);
}

function compareOfflineChannels(a: FollowedChannel, b: FollowedChannel): number {
  const aLast = a.lastWatched ? new Date(a.lastWatched).getTime() : null;
  const bLast = b.lastWatched ? new Date(b.lastWatched).getTime() : null;

  // 兩邊都有 lastWatched 直接回差值：相等回 0 維持輸入順序，
  // 不可落到 followedAt 比較（XC 辯論確認的既有語意）
  if (aLast !== null && bLast !== null) return bLast - aLast;
  if (aLast !== null && bLast === null) return -1;
  if (aLast === null && bLast !== null) return 1;

  return compareFollowedThenName(a, b);
}

function sortFollowedChannels(channels: FollowedChannel[]): FollowedChannel[] {
  return [...channels].sort((a, b) => {
    if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;

    const messageDiff = (b.messageCount || 0) - (a.messageCount || 0);
    if (messageDiff !== 0) {
      return messageDiff;
    }

    return a.isLive && b.isLive ? compareLiveChannels(a, b) : compareOfflineChannels(a, b);
  });
}

function mapSummaryRowsToFollowedChannels(rows: ViewerChannelSummaryRow[]): FollowedChannel[] {
  return rows.map((row) => ({
    id: row.channelId,
    channelName: row.channelName,
    displayName: row.displayName,
    avatarUrl:
      row.avatarUrl ||
      `https://ui-avatars.com/api/?name=${encodeURIComponent(row.displayName)}&background=6366f1&color=fff&size=150`,
    category: row.category || "Uncategorized", // UY
    isLive: Boolean(row.isLive),
    viewerCount: row.viewerCount,
    streamStartedAt:
      row.streamStartedAt instanceof Date
        ? row.streamStartedAt.toISOString()
        : row.streamStartedAt || null,
    followedAt:
      row.followedAt instanceof Date ? row.followedAt.toISOString() : row.followedAt || null,
    tags: ["中文", "遊戲"],
    lastWatched:
      row.lastWatched instanceof Date ? row.lastWatched.toISOString() : row.lastWatched || null,
    totalWatchMinutes: row.totalWatchMin,
    messageCount: row.messageCount,
    isExternal: Boolean(row.isExternal),
  }));
}

interface DailyWatchAggregateRow {
  channelId: string;
  dailyWatchMin: number;
  // ISO 字串（JSON 快取 L1/Redis 型別一致）；null = 無正秒數列
  dailyLastWatched: string | null;
}

/**
 * 第 6 輪審查 WB（PERF-1）：daily 全歷史加總拆成獨立快取，只掛 viewer tag。
 * 原本加總嵌在清單查詢裡，清單快取被 VIEWER_CHANNELS tag 清掉（開關台/
 * 換遊戲/換場）就重跑全歷史 SUM；拆開後直播狀態變動不再觸發加總，
 * 只在 viewer 資料變動（extension 上報、訊息 flush、隱私清除、刪帳皆清
 * viewer tag）或 TTL 到期時重算。少數寫入路徑（如 watch-time 心跳）
 * 本來就不清 tag、靠清單 TTL 兜底；加總快取同 TTL，最壞陳舊由約
 * 3 分鐘變約 6 分鐘，時數計算語意不變（UL 單一來源仍待決策）。
 * 不用「只算近期頻道」過濾：lifetime 不保證 ≥ daily 加總（chat 上修
 * daily 不同步 lifetime、心跳逐日 floor），跳過舊頻道會讓顯示倒退；
 * 且無 (viewerId, updatedAt) 索引，找近期頻道與全加總同成本。
 * watchSeconds > 0 過濾與原 SQL 的 MAX(date) FILTER 等價，SUM 排除
 * 0 秒列不影響總和（寫入端皆 clamp ≥ 0）。
 */
async function getDailyWatchAggregate(viewerId: string): Promise<DailyWatchAggregateRow[]> {
  const ttl = getAdaptiveTTL(CacheTTL.MEDIUM, cacheManager);
  return getOrSetWithOptionalTags(
    `viewer:${viewerId}:daily_watch`,
    async () => {
      const rows = await prisma.viewerChannelDailyStat.groupBy({
        by: ["channelId"],
        where: { viewerId, watchSeconds: { gt: 0 } },
        _sum: { watchSeconds: true },
        _max: { date: true },
      });
      return rows.map((row) => ({
        channelId: row.channelId,
        // 與 Int 欄位一致 FLOOR 取整分鐘，避免四捨五入偏高 1 分鐘
        dailyWatchMin: Math.floor((row._sum.watchSeconds ?? 0) / 60),
        dailyLastWatched: row._max.date ? row._max.date.toISOString() : null,
      }));
    },
    ttl,
    [`viewer:${viewerId}`]
  );
}

async function fetchSummaryRows(viewerId: string): Promise<ViewerChannelSummaryRow[]> {
  try {
    const dailyWatch = await getDailyWatchAggregate(viewerId);
    // WB：加總結果以 VALUES 餵回原查詢，GREATEST/來源聯集語意不動；
    // 空陣列用 WHERE false 的型別化空集合
    const dailyWatchCte =
      dailyWatch.length > 0
        ? Prisma.sql`daily_watch("channelId", "dailyWatchMin", "dailyLastWatched") AS (
            VALUES ${Prisma.join(
              dailyWatch.map(
                (row) =>
                  Prisma.sql`(${row.channelId}::text, ${row.dailyWatchMin}::int, ${row.dailyLastWatched}::timestamp)`
              )
            )}
          )`
        : Prisma.sql`daily_watch AS (
            SELECT NULL::text AS "channelId", 0 AS "dailyWatchMin",
                   NULL::timestamp AS "dailyLastWatched"
            WHERE false
          )`;
    return await prisma.$queryRaw<ViewerChannelSummaryRow[]>(Prisma.sql`
      WITH ${dailyWatchCte},
      follow_rows AS (
        SELECT "channelId", "followedAt"
        FROM user_follows
        WHERE "userId" = ${viewerId} AND "userType" = 'viewer'
      ),
      -- 心跳/留言只建 daily/lifetime 列、不補 summary 列；
      -- 讀取端以來源聯集補齊，否則已有 summary 的觀眾新觀看/留言頻道
      -- 要等追蹤同步或每日 job 重建摘要才會出現（清快取也沒用）。
      merged_channels AS (
        SELECT "channelId" FROM viewer_channel_summary WHERE "viewerId" = ${viewerId}
        UNION
        SELECT "channelId" FROM viewer_channel_lifetime_stats WHERE "viewerId" = ${viewerId}
        UNION
        SELECT "channelId" FROM daily_watch
        UNION
        SELECT "channelId" FROM follow_rows
      )
      SELECT
        ${viewerId}::text AS "viewerId",
        mc."channelId",
        c."twitchChannelId",
        COALESCE(c."channelName", vcs."channelName") AS "channelName",
        COALESCE(s."displayName", vcs."displayName", c."channelName") AS "displayName",
        COALESCE(s."avatarUrl", vcs."avatarUrl", '') AS "avatarUrl",
        CASE WHEN c.id IS NOT NULL THEN c."currentGameName" ELSE vcs.category END AS category, -- TL
        COALESCE(c."isLive", vcs."isLive", false) AS "isLive",
        CASE WHEN c.id IS NOT NULL THEN c."currentViewerCount" ELSE vcs."viewerCount" END AS "viewerCount",
        CASE WHEN c.id IS NOT NULL THEN c."currentStreamStartedAt" ELSE vcs."streamStartedAt" END AS "streamStartedAt",
        GREATEST(l."lastWatchedAt", vcs."lastWatched", dw."dailyLastWatched") AS "lastWatched", -- TR
        GREATEST(
          COALESCE(l."totalWatchTimeMinutes", 0),
          COALESCE(dw."dailyWatchMin", 0),
          COALESCE(vcs."totalWatchMin", 0)
        )::int AS "totalWatchMin",
        COALESCE(l."totalMessages", vcs."messageCount", 0) AS "messageCount",
        COALESCE(vcs."isExternal", c.source = 'external', false) AS "isExternal",
        COALESCE(f."followedAt", vcs."followedAt") AS "followedAt",
        COALESCE(vcs."updatedAt", CURRENT_TIMESTAMP) AS "updatedAt"
      FROM merged_channels mc
      LEFT JOIN viewer_channel_summary vcs
        ON vcs."viewerId" = ${viewerId} AND vcs."channelId" = mc."channelId"
      LEFT JOIN channels c ON c.id = mc."channelId"
      LEFT JOIN streamers s ON s.id = c."streamerId"
      LEFT JOIN viewer_channel_lifetime_stats l
        ON l."viewerId" = ${viewerId} AND l."channelId" = mc."channelId"
      LEFT JOIN daily_watch dw ON dw."channelId" = mc."channelId"
      LEFT JOIN follow_rows f ON f."channelId" = mc."channelId"
      WHERE c.id IS NOT NULL OR vcs."channelId" IS NOT NULL
    `);
  } catch (error) {
    logger.debug("ViewerService", "viewer_channel_summary 尚未就緒，改用來源查詢回退", error);
    return [];
  }
}

interface ExistingSummaryRow {
  channelId: string;
  channelName: string;
  displayName: string;
  avatarUrl: string;
  category: string | null;
  isLive: boolean;
  viewerCount: number | null;
  streamStartedAt: Date | null;
  lastWatched: Date | null;
  totalWatchMin: number;
  messageCount: number;
  isExternal: boolean;
  followedAt: Date | null;
  updatedAt: Date | null;
}

function buildNextSummaryRows(rows: FollowedChannelResult[]): Map<string, PersistableSummaryRow> {
  const nextRows = new Map<string, PersistableSummaryRow>();
  for (const row of rows) {
    // 複製新物件：computed 之後還要回給使用者，不可就地改
    nextRows.set(row.id, {
      channelId: row.id,
      channelName: row.channelName,
      displayName: row.displayName,
      avatarUrl: row.avatarUrl,
      category: row.category,
      isLive: row.isLive,
      viewerCount: row.viewerCount,
      streamStartedAt: row.streamStartedAt,
      lastWatched: row.lastWatched,
      totalWatchMin: row.totalWatchMinutes,
      messageCount: row.messageCount,
      isExternal: row.isExternal,
      followedAt: row.followedAt,
    });
  }
  return nextRows;
}

async function applyLifetimeCounts(
  tx: Prisma.TransactionClient,
  viewerId: string,
  nextRows: Map<string, PersistableSummaryRow>
): Promise<void> {
  // 鎖後重讀 lifetime messageCount，避免清除訊息
  // 後把鎖前算出的舊值寫回 summary
  const lifetimeRows = await tx.viewerChannelLifetimeStats.findMany({
    where: { viewerId },
    select: { channelId: true, totalMessages: true, totalWatchTimeMinutes: true },
  });
  const lifetimeByChannel = new Map(lifetimeRows.map((r) => [r.channelId, r]));
  for (const row of nextRows.values()) {
    const lt = lifetimeByChannel.get(row.channelId);
    row.messageCount = lt?.totalMessages ?? 0;
    if (lt && Number.isFinite(lt.totalWatchTimeMinutes))
      row.totalWatchMin = Math.max(lt.totalWatchTimeMinutes, 0); // SV
  }
}

function planSummaryWrites(
  existingRows: ExistingSummaryRow[],
  nextRows: Map<string, PersistableSummaryRow>,
  snapshotAt: Date
): { deletes: string[]; inserts: PersistableSummaryRow[]; updates: PersistableSummaryRow[] } {
  const existingByChannelId = new Map(existingRows.map((row) => [row.channelId, row]));
  const deletes: string[] = [];
  const inserts: PersistableSummaryRow[] = [];
  const updates: PersistableSummaryRow[] = [];

  for (const existing of existingRows) {
    if (
      !nextRows.has(existing.channelId) &&
      (!existing.updatedAt || existing.updatedAt < snapshotAt)
    ) {
      deletes.push(existing.channelId); // TB
    }
  }

  for (const nextRow of nextRows.values()) {
    const existing = existingByChannelId.get(nextRow.channelId);
    if (!existing) {
      inserts.push(nextRow);
      continue;
    }
    if (hasSummaryRowChanges(existing, nextRow)) {
      updates.push(nextRow);
    }
  }
  return { deletes, inserts, updates };
}

async function executeSummaryDeletes(
  tx: Prisma.TransactionClient,
  viewerId: string,
  deletes: string[]
): Promise<void> {
  for (let i = 0; i < deletes.length; i += IN_QUERY_CHUNK_SIZE) {
    const deleteChunk = deletes.slice(i, i + IN_QUERY_CHUNK_SIZE);
    await tx.$executeRaw(Prisma.sql`
    DELETE FROM viewer_channel_summary
    WHERE "viewerId" = ${viewerId}
      AND "channelId" IN (${Prisma.join(deleteChunk)})
  `);
  }
}

async function executeSummaryInserts(
  tx: Prisma.TransactionClient,
  viewerId: string,
  inserts: PersistableSummaryRow[]
): Promise<void> {
  for (let i = 0; i < inserts.length; i += SUMMARY_WRITE_CHUNK_SIZE) {
    const insertChunk = inserts.slice(i, i + SUMMARY_WRITE_CHUNK_SIZE);
    const values = insertChunk.map(
      (row) =>
        Prisma.sql`(
      ${viewerId}::text,
      ${row.channelId}::text,
      ${row.channelName}::text,
      ${row.displayName}::text,
      ${row.avatarUrl}::text,
      ${row.category}::text,
      ${row.isLive}::boolean,
      ${row.viewerCount}::integer,
      ${row.streamStartedAt}::timestamptz,
      ${row.lastWatched}::timestamptz,
      ${row.totalWatchMin}::integer,
      ${row.messageCount}::integer,
      ${row.isExternal}::boolean,
      ${row.followedAt}::timestamptz,
      CURRENT_TIMESTAMP
    )`
    );

    await tx.$executeRaw(Prisma.sql`
    INSERT INTO viewer_channel_summary (
      "viewerId",
      "channelId",
      "channelName",
      "displayName",
      "avatarUrl",
      category,
      "isLive",
      "viewerCount",
      "streamStartedAt",
      "lastWatched",
      "totalWatchMin",
      "messageCount",
      "isExternal",
      "followedAt",
      "updatedAt"
    )
    VALUES ${Prisma.join(values)}
    -- 並發刷新（getFollowedChannels）可能在 findMany 之後
    -- 搶先插入同一 (viewerId, channelId)，改 upsert 避免撞主鍵整批失敗。
    ON CONFLICT ("viewerId", "channelId") DO UPDATE SET
      "channelName" = EXCLUDED."channelName",
      "displayName" = EXCLUDED."displayName",
      "avatarUrl" = EXCLUDED."avatarUrl",
      category = EXCLUDED.category,
      "isLive" = EXCLUDED."isLive",
      "viewerCount" = EXCLUDED."viewerCount",
      "streamStartedAt" = EXCLUDED."streamStartedAt",
      "lastWatched" = EXCLUDED."lastWatched",
      "totalWatchMin" = EXCLUDED."totalWatchMin",
      "messageCount" = EXCLUDED."messageCount",
      "isExternal" = EXCLUDED."isExternal",
      "followedAt" = EXCLUDED."followedAt",
      "updatedAt" = EXCLUDED."updatedAt"
  `);
  }
}

async function executeSummaryUpdates(
  tx: Prisma.TransactionClient,
  viewerId: string,
  updates: PersistableSummaryRow[]
): Promise<void> {
  for (let i = 0; i < updates.length; i += SUMMARY_WRITE_CHUNK_SIZE) {
    const updateChunk = updates.slice(i, i + SUMMARY_WRITE_CHUNK_SIZE);
    const values = updateChunk.map(
      (row) =>
        Prisma.sql`(
      ${row.channelId}::text,
      ${row.channelName}::text,
      ${row.displayName}::text,
      ${row.avatarUrl}::text,
      ${row.category}::text,
      ${row.isLive}::boolean,
      ${row.viewerCount}::integer,
      ${row.streamStartedAt}::timestamptz,
      ${row.lastWatched}::timestamptz,
      ${row.totalWatchMin}::integer,
      ${row.messageCount}::integer,
      ${row.isExternal}::boolean,
      ${row.followedAt}::timestamptz
    )`
    );

    await tx.$executeRaw(Prisma.sql`
    WITH updates(
      "channelId",
      "channelName",
      "displayName",
      "avatarUrl",
      category,
      "isLive",
      "viewerCount",
      "streamStartedAt",
      "lastWatched",
      "totalWatchMin",
      "messageCount",
      "isExternal",
      "followedAt"
    ) AS (
      VALUES ${Prisma.join(values)}
    )
    UPDATE viewer_channel_summary
    SET
      "channelName" = (SELECT updates."channelName" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "displayName" = (SELECT updates."displayName" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "avatarUrl" = (SELECT updates."avatarUrl" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      category = (SELECT updates.category FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "isLive" = (SELECT updates."isLive" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "viewerCount" = (SELECT updates."viewerCount" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "streamStartedAt" = (SELECT updates."streamStartedAt" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "lastWatched" = (SELECT updates."lastWatched" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "totalWatchMin" = (SELECT updates."totalWatchMin" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "messageCount" = (SELECT updates."messageCount" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "isExternal" = (SELECT updates."isExternal" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "followedAt" = (SELECT updates."followedAt" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
      "updatedAt" = CURRENT_TIMESTAMP
    WHERE "viewerId" = ${viewerId}
      AND "channelId" IN (SELECT "channelId" FROM updates)
  `);
  }
}

async function persistSummaryRows(
  viewerId: string,
  rows: FollowedChannelResult[],
  snapshotAt = new Date()
): Promise<void> {
  try {
    if (rows.length === 0) {
      // 空 rows 只刪不寫，不需資格檢查
      await prisma.$executeRaw(Prisma.sql`
        DELETE FROM viewer_channel_summary
        WHERE "viewerId" = ${viewerId} AND "updatedAt" < ${snapshotAt}
      `); // 不刪快照後新建列
      return;
    }

    const nextRows = buildNextSummaryRows(rows);

    await prisma.$transaction(
      async (tx) => {
        await lockViewerWrites(tx, [viewerId]); // SV
        const eligible = await lockViewerEligible(tx, viewerId);
        if (!eligible) {
          return;
        }
        await applyLifetimeCounts(tx, viewerId, nextRows);
        const existingRows = await tx.viewerChannelSummary.findMany({
          where: { viewerId },
          select: {
            channelId: true,
            channelName: true,
            displayName: true,
            avatarUrl: true,
            category: true,
            isLive: true,
            viewerCount: true,
            streamStartedAt: true,
            lastWatched: true,
            totalWatchMin: true,
            messageCount: true,
            isExternal: true,
            followedAt: true,
            updatedAt: true,
          },
        });

        const { deletes, inserts, updates } = planSummaryWrites(existingRows, nextRows, snapshotAt);

        // 寫入段整段包 tx，開頭 FOR SHARE 檢查 viewer 資格
        // 刪帳已 commit 就整段跳過，避免重建摘要永久殘留。
        // 不合格直接 return 不 throw，否則 pending 重試機制會一直重排。
        await executeSummaryDeletes(tx, viewerId, deletes);
        await executeSummaryInserts(tx, viewerId, inserts);
        await executeSummaryUpdates(tx, viewerId, updates);
      },
      { maxWait: 6000, timeout: 15000 }
    );
  } catch (error) {
    logger.warn("ViewerService", "寫入 viewer_channel_summary 失敗", error);
    // 不再吞錯，讓 follow-sync/ lifetime job的摘要刷新
    // 能偵測寫入失敗並排回 pending 重試；getFollowedChannels 降級路徑由呼叫端 catch。
    throw error;
  }
}

function hasSummaryRowChanges(
  existing: {
    channelName: string;
    displayName: string;
    avatarUrl: string;
    category: string | null;
    isLive: boolean;
    viewerCount: number | null;
    streamStartedAt: Date | null;
    lastWatched: Date | null;
    totalWatchMin: number;
    messageCount: number;
    isExternal: boolean;
    followedAt: Date | null;
  },
  next: PersistableSummaryRow
): boolean {
  return (
    existing.channelName !== next.channelName ||
    existing.displayName !== next.displayName ||
    existing.avatarUrl !== next.avatarUrl ||
    existing.category !== next.category ||
    existing.isLive !== next.isLive ||
    existing.viewerCount !== next.viewerCount ||
    normalizeComparableDate(existing.streamStartedAt) !==
      normalizeComparableDate(next.streamStartedAt) ||
    normalizeComparableDate(existing.lastWatched) !== normalizeComparableDate(next.lastWatched) ||
    existing.totalWatchMin !== next.totalWatchMin ||
    existing.messageCount !== next.messageCount ||
    existing.isExternal !== next.isExternal ||
    normalizeComparableDate(existing.followedAt) !== normalizeComparableDate(next.followedAt)
  );
}

function normalizeComparableDate(value: Date | string | null): number | null {
  if (!value) {
    return null;
  }

  const date = value instanceof Date ? value : new Date(value);
  const timestamp = date.getTime();
  return Number.isNaN(timestamp) ? null : timestamp;
}

function toIsoStringOrNull(value: Date | string | null): string | null {
  if (!value) {
    return null;
  }

  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  return date.toISOString();
}

async function buildFollowedChannelsFromSource(viewerId: string): Promise<FollowedChannelResult[]> {
  type SourceRow = {
    id: string;
    channelName: string;
    isLive: number | boolean;
    hasActiveSession: number | boolean;
    currentViewerCount: number | null;
    currentStreamStartedAt: Date | string | null;
    currentGameName: string | null;
    source: string;
    displayName: string | null;
    avatarUrl: string | null;
    totalWatchTimeMinutes: number | null;
    totalMessages: number | null;
    lastWatchedAt: Date | string | null;
    followedAt: Date | string | null;
  };

  const rows = await prisma.$queryRaw<SourceRow[]>(Prisma.sql`
    WITH stat_rows AS (
      SELECT "channelId", "totalWatchTimeMinutes", "totalMessages", "lastWatchedAt"
      FROM viewer_channel_lifetime_stats
      WHERE "viewerId" = ${viewerId}
    ),
    daily_watch AS (
      -- FLOOR 取整分鐘，寫入 Int 欄位時不再被四捨五入
      SELECT "channelId", FLOOR(SUM("watchSeconds")::float8 / 60)::int AS "dailyWatchMin",
             MAX(date) FILTER (WHERE "watchSeconds" > 0) AS "dailyLastWatched"
      FROM viewer_channel_daily_stats
      WHERE "viewerId" = ${viewerId}
      GROUP BY "channelId"
    ),
    follow_rows AS (
      SELECT "channelId", "followedAt"
      FROM user_follows
      WHERE "userId" = ${viewerId} AND "userType" = 'viewer'
    ),
    merged_channels AS (
      SELECT "channelId" FROM stat_rows
      UNION
      SELECT "channelId" FROM daily_watch
      UNION
      SELECT "channelId" FROM follow_rows
    ),
    active_sessions AS (
      SELECT "channelId", 1 AS "hasActiveSession"
      FROM stream_sessions
      WHERE "endedAt" IS NULL
        AND "channelId" IN (SELECT "channelId" FROM merged_channels)
      GROUP BY "channelId"
    )
    SELECT
      c.id,
      c."channelName",
      c."isLive",
      COALESCE(a."hasActiveSession", 0) AS "hasActiveSession",
      c."currentViewerCount",
      c."currentStreamStartedAt",
      c."currentGameName",
      c.source,
      s."displayName",
      s."avatarUrl",
      GREATEST(COALESCE(st."totalWatchTimeMinutes", 0), COALESCE(dw."dailyWatchMin", 0)) AS "totalWatchTimeMinutes",
      st."totalMessages",
      GREATEST(st."lastWatchedAt", dw."dailyLastWatched") AS "lastWatchedAt", -- TR
      f."followedAt"
    FROM merged_channels mc
    JOIN channels c ON c.id = mc."channelId"
    LEFT JOIN streamers s ON s.id = c."streamerId"
    LEFT JOIN stat_rows st ON st."channelId" = c.id
    LEFT JOIN daily_watch dw ON dw."channelId" = c.id
    LEFT JOIN follow_rows f ON f."channelId" = c.id
    LEFT JOIN active_sessions a ON a."channelId" = c.id
    ORDER BY COALESCE(st."lastWatchedAt", f."followedAt", c."updatedAt") DESC
  `);

  return rows.map((row) => {
    const displayName = row.displayName || row.channelName;
    const avatarUrl =
      row.avatarUrl ||
      `https://ui-avatars.com/api/?name=${encodeURIComponent(displayName)}&background=6366f1&color=fff&size=150`;

    return {
      id: row.id,
      channelName: row.channelName,
      displayName,
      avatarUrl,
      category: row.currentGameName || "Uncategorized", // UY
      isLive: Boolean(row.isLive) || Boolean(row.hasActiveSession),
      viewerCount: row.currentViewerCount ?? null,
      streamStartedAt: toIsoStringOrNull(row.currentStreamStartedAt),
      followedAt: toIsoStringOrNull(row.followedAt),
      tags: ["中文", "遊戲"],
      lastWatched: toIsoStringOrNull(row.lastWatchedAt),
      totalWatchMinutes: row.totalWatchTimeMinutes ?? 0,
      messageCount: row.totalMessages ?? 0,
      isExternal: row.source === ChannelSource.EXTERNAL,
    };
  });
}

export async function refreshViewerChannelSummaryForViewer(viewerId: string): Promise<void> {
  const snapshotAt = new Date();
  const rows = await buildFollowedChannelsFromSource(viewerId);
  await persistSummaryRows(viewerId, rows, snapshotAt);
  await cacheManager.invalidateTag(`viewer:${viewerId}`);
}

/**
 * 從 lifetime_stats 同步 messageCount 和 totalWatchMin 到 summary 表
 * 確保即使 LEFT JOIN 失效，summary 表也有合理的最新值
 *
 * 拿掉 SET/WHERE 內兩次 viewer_channel_daily_stats 全歷史 SUM。
 * vcs."totalWatchMin" 唯一讀取端 fetchSummaryRows 已 GREATEST(lifetime, daily SUM, vcs)
 * 合併，sync 再算 daily SUM 只是重複成本；重建路徑（buildFollowedChannelsFromSource）仍含 daily。
 */
export async function syncSummaryStatsFromLifetime(viewerId: string): Promise<void> {
  try {
    // 先 FOR SHARE 鎖 viewer，與清除 tx 序列化，snapshot 不用舊值
    await prisma.$transaction(async (tx) => {
      await lockViewerWrites(tx, [viewerId]); // SV
      await tx.$executeRaw(Prisma.sql`
        SELECT id FROM viewers WHERE id = ${viewerId}::text FOR SHARE
      `);
      await tx.$executeRaw(Prisma.sql`
      UPDATE viewer_channel_summary
      SET
        "messageCount" = COALESCE(
          (SELECT l."totalMessages"
           FROM viewer_channel_lifetime_stats l
           WHERE l."viewerId" = viewer_channel_summary."viewerId"
             AND l."channelId" = viewer_channel_summary."channelId"),
          "messageCount"
        ),
        "totalWatchMin" = GREATEST(
          "totalWatchMin",
          COALESCE(
            (SELECT l."totalWatchTimeMinutes"
             FROM viewer_channel_lifetime_stats l
             WHERE l."viewerId" = viewer_channel_summary."viewerId"
               AND l."channelId" = viewer_channel_summary."channelId"),
            0
          )
        ),
        "updatedAt" = CURRENT_TIMESTAMP
      WHERE "viewerId" = ${viewerId}
        AND (
          "messageCount" IS DISTINCT FROM COALESCE(
            (SELECT l."totalMessages"
             FROM viewer_channel_lifetime_stats l
             WHERE l."viewerId" = viewer_channel_summary."viewerId"
               AND l."channelId" = viewer_channel_summary."channelId"),
            "messageCount"
          )
          OR "totalWatchMin" IS DISTINCT FROM GREATEST(
            "totalWatchMin",
            COALESCE(
              (SELECT l."totalWatchTimeMinutes"
               FROM viewer_channel_lifetime_stats l
               WHERE l."viewerId" = viewer_channel_summary."viewerId"
                 AND l."channelId" = viewer_channel_summary."channelId"),
              0
            )
          )
        )
      `);
    });
  } catch (error) {
    logger.debug("ViewerService", "從 lifetime_stats 同步摘要統計失敗", error);
  }
}

function scheduleSummaryStatsSync(viewerId: string): Promise<void> {
  const existing = pendingSummarySyncs.get(viewerId);
  if (existing) {
    return existing;
  }

  // 每位觀眾節流，時間戳於啟動時記錄（失敗也算，避免錯誤時每次輪詢重試）
  const now = Date.now();
  const lastAt = lastSummarySyncAt.get(viewerId);
  if (lastAt !== undefined && now - lastAt < SUMMARY_SYNC_THROTTLE_MS) {
    return Promise.resolve();
  }
  if (lastSummarySyncAt.size >= SUMMARY_SYNC_THROTTLE_PRUNE_SIZE) {
    for (const [id, at] of lastSummarySyncAt) {
      if (now - at >= SUMMARY_SYNC_THROTTLE_MS) lastSummarySyncAt.delete(id);
    }
  }
  lastSummarySyncAt.set(viewerId, now);

  const syncPromise = syncSummaryStatsFromLifetime(viewerId).finally(() => {
    pendingSummarySyncs.delete(viewerId);
  });

  pendingSummarySyncs.set(viewerId, syncPromise);
  return syncPromise;
}

export async function refreshViewerChannelSummaryForChannels(
  snapshots: SummaryChannelSnapshot[]
): Promise<void> {
  if (snapshots.length === 0) {
    return;
  }

  try {
    const deduped = Array.from(
      snapshots
        .reduce(
          (map, snapshot) => map.set(snapshot.channelId, snapshot),
          new Map<string, SummaryChannelSnapshot>()
        )
        .values()
    );

    const CHUNK_SIZE = 120;
    for (let i = 0; i < deduped.length; i += CHUNK_SIZE) {
      const chunk = deduped.slice(i, i + CHUNK_SIZE);
      const values = chunk.map(
        (snapshot) =>
          Prisma.sql`(${snapshot.channelId}::text, ${snapshot.isLive}::boolean, ${snapshot.viewerCount}::integer, ${
            snapshot.streamStartedAt
          }::timestamptz, ${snapshot.category}::text)`
      );

      await prisma.$executeRaw(Prisma.sql`
        WITH updates("channelId", "isLive", "viewerCount", "streamStartedAt", category) AS (
          VALUES ${Prisma.join(values)}
        )
        UPDATE viewer_channel_summary
        SET
          "isLive" = (SELECT updates."isLive" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
          "viewerCount" = (SELECT updates."viewerCount" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
          "streamStartedAt" = (SELECT updates."streamStartedAt" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
          category = (SELECT updates.category FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId"),
          "updatedAt" = CURRENT_TIMESTAMP
        WHERE "channelId" IN (SELECT "channelId" FROM updates)
          AND (
            "isLive" IS DISTINCT FROM (SELECT updates."isLive" FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId")
            OR "viewerCount" IS DISTINCT FROM (SELECT updates."viewerCount"::integer FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId")
            OR "streamStartedAt" IS DISTINCT FROM (SELECT updates."streamStartedAt"::timestamptz FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId")
            OR category IS DISTINCT FROM (SELECT updates.category FROM updates WHERE updates."channelId" = viewer_channel_summary."channelId")
          )
      `);
    }
  } catch (error) {
    logger.warn("ViewerService", "更新摘要表中的頻道直播快照失敗", error);
  }
}

export async function warmViewerChannelsCache(limit = 100): Promise<void> {
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const active = await prisma.viewerChannelLifetimeStats.findMany({
    where: {
      lastWatchedAt: {
        gte: oneDayAgo,
      },
    },
    select: {
      viewerId: true,
    },
    distinct: ["viewerId"],
    take: limit,
  });

  const viewerIds = active.map((row) => row.viewerId);
  if (viewerIds.length === 0) {
    return;
  }

  const CONCURRENCY = 8;
  for (let i = 0; i < viewerIds.length; i += CONCURRENCY) {
    const batch = viewerIds.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map((viewerId) => getFollowedChannels(viewerId))
    );

    results.forEach((result, index) => {
      if (result.status === "rejected") {
        // batch[index] 是 viewerId 明文，變數名不在 DP lint 名單內所以沒被擋
        logger.warn(
          "ViewerService",
          `預熱觀眾快取失敗：viewer=${hashLogId(batch[index])}`,
          result.reason
        );
      }
    });
  }
}
