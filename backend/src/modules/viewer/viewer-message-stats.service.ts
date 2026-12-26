import { z } from "zod";

import { toUtcDateKey, isSupportedStatsYear } from "../../utils/iso-date";
import { prisma } from "../../db/prisma";
import { cacheManager, CacheTTL, getAdaptiveTTL } from "../../utils/cache-manager";
import { CacheTags, MAX_STATS_RANGE_DAYS } from "../../constants";

const MAX_RANGE_DAYS = MAX_STATS_RANGE_DAYS;
const MAX_DAILY_BREAKDOWN_ROWS = 400;

export const viewerMessageStatsResultSchema = z.object({
  channelId: z.string(),
  timeRange: z.object({
    startDate: z.string(),
    endDate: z.string(),
  }),
  summary: z.object({
    totalMessages: z.number(),
    avgMessagesPerStream: z.number(),
    mostActiveDate: z.string().nullable(),
    mostActiveDateCount: z.number(),
    lastMessageAt: z.string().nullable(),
  }),
  interactionBreakdown: z.object({
    chatMessages: z.number(),
    subscriptions: z.number(),
    cheers: z.number(),
    giftSubs: z.number(),
    raids: z.number(),
    totalBits: z.number(),
  }),
  dailyBreakdown: z.array(
    z.object({
      date: z.string(),
      totalMessages: z.number(),
      chatMessages: z.number(),
      subscriptions: z.number(),
      cheers: z.number(),
    })
  ),
});
export type ViewerMessageStatsResult = z.infer<typeof viewerMessageStatsResultSchema>;

// 日期範圍正規化自 getViewerMessageStats 抽出（純搬移，
// fallback/截斷/floor-ceil 順序不變；now 留在 helper 內，endDate 原地
// setTime 不會改到呼叫端物件）。
function resolveMessageStatsRange(
  startDateStr?: string,
  endDateStr?: string
): { startDate: Date; endDate: Date } {
  const now = new Date();
  // 內部呼叫端（channel-detail）傳完整 ISO datetime，
  // 不能在 service 層只收純日期；但年份超出支援範圍的值要 fallback，
  // 否則減 30 天可變 Invalid Date、toISOString() 拋 RangeError 變 500。
  const parsedEndDate = endDateStr ? new Date(endDateStr) : now;
  const endDate =
    Number.isNaN(parsedEndDate.getTime()) || !isSupportedStatsYear(parsedEndDate)
      ? now
      : parsedEndDate;

  const parsedStartDate = startDateStr
    ? new Date(startDateStr)
    : new Date(endDate.getTime() - 30 * 24 * 60 * 60 * 1000);

  const fallbackStartDate = new Date(endDate.getTime() - 30 * 24 * 60 * 60 * 1000);
  let startDate =
    Number.isNaN(parsedStartDate.getTime()) || !isSupportedStatsYear(parsedStartDate)
      ? fallbackStartDate
      : parsedStartDate;

  if (startDate > endDate) {
    startDate = fallbackStartDate;
  }

  const endMidnight = new Date(
    Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate())
  );
  const maxRangeStart = new Date(endMidnight.getTime() - MAX_RANGE_DAYS * 24 * 60 * 60 * 1000);
  if (startDate < maxRangeStart) {
    startDate = maxRangeStart;
  }

  // daily agg 的 date 是 UTC 午夜列，快取 key 只到
  // 日期；查詢若用帶時分的完整時間，同一 key 可對應不同涵蓋列
  //（無 startDate 時起點 now-30d 帶時分排除起始日、BFF 午夜起點
  // 包含起始日），互相覆蓋差一天。正規化：start ceil、end floor 到
  // UTC 午夜（ceil 保留原實際涵蓋列，不把 30 天變 31 天），key 與
  // 查詢一致；ceil 後 start>end（同日帶時分）夾到 end。
  const floorUtcDay = (d: Date) =>
    new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  endDate.setTime(floorUtcDay(endDate).getTime());
  const startFloor = floorUtcDay(startDate);
  startDate =
    startFloor.getTime() === startDate.getTime()
      ? startFloor
      : new Date(startFloor.getTime() + 24 * 60 * 60 * 1000);
  if (startDate > endDate) {
    startDate = new Date(endDate.getTime());
  }
  return { startDate, endDate };
}

/**
 * 頻道存在檢查。
 * 必須在 getViewerMessageStats 的快取外呼叫：每次請求都查，頻道刪除
 * 後立即 404，不回快取裡的假零資料。不併入 getViewerMessageStats
 * 回 null——channel-detail 內部呼叫端語意不同。
 */
export { channelExists } from "../../services/channel-lookup.service";

export async function getViewerMessageStats(
  viewerId: string,
  channelId: string,
  startDateStr?: string,
  endDateStr?: string
): Promise<ViewerMessageStatsResult> {
  const { startDate, endDate } = resolveMessageStatsRange(startDateStr, endDateStr);

  const startKey = toUtcDateKey(startDate);
  const endKey = toUtcDateKey(endDate);
  const cacheKey = `viewer:${viewerId}:channel:${channelId}:msgstats:${startKey}:${endKey}`;
  const ttl = getAdaptiveTTL(CacheTTL.MEDIUM, cacheManager);

  return cacheManager.getOrSetWithTags(
    cacheKey,
    async () => {
      const aggs = await prisma.viewerChannelMessageDailyAgg.findMany({
        where: {
          viewerId,
          channelId,
          date: {
            gte: startDate,
            lte: endDate,
          },
        },
        orderBy: { date: "asc" },
        take: MAX_DAILY_BREAKDOWN_ROWS,
        select: {
          date: true,
          totalMessages: true,
          chatMessages: true,
          subscriptions: true,
          cheers: true,
          giftSubs: true,
          raids: true,
          totalBits: true,
        },
      });

      const summary = {
        totalMessages: 0,
        chatMessages: 0,
        subscriptions: 0,
        cheers: 0,
        giftSubs: 0,
        raids: 0,
        totalBits: 0,
      };

      const dailyBreakdown = aggs.map((agg) => {
        summary.totalMessages += agg.totalMessages;
        summary.chatMessages += agg.chatMessages;
        summary.subscriptions += agg.subscriptions;
        summary.cheers += agg.cheers;
        summary.giftSubs += agg.giftSubs;
        summary.raids += agg.raids;
        summary.totalBits += agg.totalBits || 0;

        return {
          date: toUtcDateKey(agg.date),
          totalMessages: agg.totalMessages,
          chatMessages: agg.chatMessages,
          subscriptions: agg.subscriptions,
          cheers: agg.cheers,
        };
      });

      // 欄位/文案是「平均每場」，分母不能用活躍日數
      //（同日兩場會高估、跨 UTC 午夜一場會低估）。改數與觀眾有留言的
      // 日期重疊的 stream_sessions（原始訊息只保留 90 天、統計範圍可達
      // 365 天，不能 join 訊息表精確歸場；同日未參加的場次也會被計入，
      // 是此口徑的已知近似）。查不到場次（紀錄缺失/場外留言）退回日數。
      const activeDays = aggs.length;
      let streamCount = 0;
      if (activeDays > 0) {
        const rangeEndExclusive = new Date(endDate.getTime() + 24 * 60 * 60 * 1000);
        const sessions = await prisma.streamSession.findMany({
          where: {
            channelId,
            startedAt: { lt: rangeEndExclusive },
            OR: [{ endedAt: null }, { endedAt: { gte: startDate } }],
          },
          select: { startedAt: true, endedAt: true },
        });
        const dayMs = 24 * 60 * 60 * 1000;
        streamCount = sessions.filter((session) =>
          aggs.some((agg) => {
            const dayStart = agg.date.getTime();
            const sessionEnd = session.endedAt ? session.endedAt.getTime() : Infinity;
            return session.startedAt.getTime() < dayStart + dayMs && sessionEnd >= dayStart;
          })
        ).length;
      }
      const denominator = streamCount > 0 ? streamCount : activeDays;
      const avgMessagesPerStream =
        denominator > 0 ? Math.round(summary.totalMessages / denominator) : 0;

      const mostActive = aggs.reduce<{ date: Date | null; count: number }>(
        (best, curr) => {
          if (curr.totalMessages > best.count) {
            return { date: curr.date, count: curr.totalMessages };
          }
          return best;
        },
        { date: null, count: 0 }
      );

      const lastAggregate = aggs.length > 0 ? aggs[aggs.length - 1] : null;
      const mostActiveDateStr = mostActive.date ? toUtcDateKey(mostActive.date) : null;

      return {
        channelId,
        timeRange: {
          startDate: toUtcDateKey(startDate),
          endDate: toUtcDateKey(endDate),
        },
        summary: {
          totalMessages: summary.totalMessages,
          avgMessagesPerStream,
          mostActiveDate: mostActiveDateStr,
          mostActiveDateCount: mostActive.count,
          lastMessageAt: lastAggregate ? toUtcDateKey(lastAggregate.date) : null,
        },
        interactionBreakdown: {
          chatMessages: summary.chatMessages,
          subscriptions: summary.subscriptions,
          cheers: summary.cheers,
          giftSubs: summary.giftSubs,
          raids: summary.raids,
          totalBits: summary.totalBits,
        },
        dailyBreakdown,
      };
    },
    ttl,
    [`viewer:${viewerId}`, `channel:${channelId}`, CacheTags.VIEWER_MESSAGE_STATS],
    { schema: viewerMessageStatsResultSchema }
  );
}
