import { toUtcDateKey } from "../../utils/iso-date";
import { prisma } from "../../db/prisma";
import { cacheManager, CacheTTL, getAdaptiveTTL } from "../../utils/cache-manager";
import { CacheTags, MAX_STATS_RANGE_DAYS } from "../../constants";
import {
  viewerChannelStatsResponseSchema,
  type ViewerChannelInfo,
  type ViewerChannelStatsResponse,
  type ViewerChannelStatsSummary,
  type ViewerDailyStat,
} from "./viewer.types";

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
  // 365 天的資料。位置在 getOrSetWithTags 之前，避免超大結果進快取。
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

// 留言數唯一來源改為 message_daily_aggs（與同頁
// getViewerMessageStats 同源），daily_stats 只提供 watchSeconds/emoteCount。
// 原先兩數來自不同表：aggs 被聚合 job 以原始訊息修正、daily_stats 只有
// flush increment 永不修正，修正過的日子同頁兩數不一致。不 fallback
// daily_stats.messageCount（混源會重現不一致）；無 agg 列的日子留言數為 0。
// 歷史日 aggs 可能含舊雙寫翻倍值（原始訊息已逾保留期無法重建），盤點
// SQL 見 prisma/migrations/README.md「留言數來源盤點」節，修正方向待使用者決定。
function aggregateStatsByDate(
  stats: Array<{ date: Date; watchSeconds: number; emoteCount: number }>,
  messageAggs: Array<{ date: Date; totalMessages: number }>
): DailyStatAggregate {
  const statsMap: DailyStatAggregate = new Map();
  const ensure = (dateKey: string) => {
    const existing = statsMap.get(dateKey) || {
      watchSeconds: 0,
      messageCount: 0,
      emoteCount: 0,
    };
    statsMap.set(dateKey, existing);
    return existing;
  };
  for (const stat of stats) {
    const entry = ensure(toUtcDateKey(stat.date));
    entry.watchSeconds += stat.watchSeconds;
    entry.emoteCount += stat.emoteCount;
  }
  for (const agg of messageAggs) {
    ensure(toUtcDateKey(agg.date)).messageCount += agg.totalMessages;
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
  // queryStartDate 已是 UTC 午夜，迴圈必須用 setUTCHours/setUTCDate；
  // 用本地時間的話，伺服器 TZ 不是 UTC 時起點會被拉到前一天、整串錯位一天。
  const cursor = new Date(queryStartDate);
  cursor.setUTCHours(0, 0, 0, 0);
  const end = new Date(queryEndDate);
  end.setUTCHours(23, 59, 59, 999);
  while (cursor <= end) {
    const dateKey = toUtcDateKey(cursor);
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
  const [stats, messageAggs, channelInfo] = await Promise.all([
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
      select: { date: true, watchSeconds: true, emoteCount: true },
    }),
    // 留言數與 message-stats 同源（aggs）
    prisma.viewerChannelMessageDailyAgg.findMany({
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
      select: { date: true, totalMessages: true },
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
  const statsMap = aggregateStatsByDate(stats, messageAggs);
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
        lastWatched: (() => {
          const lastStat = stats[stats.length - 1];
          return lastStat ? toUtcDateKey(lastStat.date) : "";
        })(),
      }
    : null;

  return {
    dailyStats,
    timeRange: {
      startDate: toUtcDateKey(queryStartDate),
      endDate: toUtcDateKey(queryEndDate),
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
  return cacheManager.getOrSetWithTags(
    range.cacheKey,
    () => loadChannelStats(viewerId, channelId, range),
    ttl,
    [`viewer:${viewerId}`, `channel:${channelId}`, CacheTags.VIEWER_STATS],
    // 頻道不存在（channel === null）時不寫快取與 tag，
    // 由 controller 回 404；否則任意 channelId 都會留下一筆假零資料快取。
    {
      shouldCache: (value) => (value as ViewerChannelStatsResponse | null)?.channel !== null,
      schema: viewerChannelStatsResponseSchema,
    }
  );
}
