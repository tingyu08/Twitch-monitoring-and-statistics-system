import { prisma } from "../../db/prisma";
import { cacheManager, CacheTTL, getAdaptiveTTL } from "../../utils/cache-manager";
import { CacheTags, MAX_STATS_RANGE_DAYS } from "../../constants";
import { isSupportedStatsYear } from "../../utils/iso-date";

const MAX_RANGE_DAYS = MAX_STATS_RANGE_DAYS;
const MAX_DAILY_BREAKDOWN_ROWS = 400;

export interface ViewerMessageStatsResult {
  channelId: string;
  timeRange: {
    startDate: string;
    endDate: string;
  };
  summary: {
    totalMessages: number;
    avgMessagesPerStream: number;
    mostActiveDate: string | null;
    mostActiveDateCount: number;
    lastMessageAt: string | null;
  };
  interactionBreakdown: {
    chatMessages: number;
    subscriptions: number;
    cheers: number;
    giftSubs: number;
    raids: number;
    totalBits: number;
  };
  dailyBreakdown: Array<{
    date: string;
    totalMessages: number;
    chatMessages: number;
    subscriptions: number;
    cheers: number;
  }>;
}

export async function getViewerMessageStats(
  viewerId: string,
  channelId: string,
  startDateStr?: string,
  endDateStr?: string
): Promise<ViewerMessageStatsResult> {
  const now = new Date();
  // 第 6 輪審查 EX：內部呼叫端（channel-detail）傳完整 ISO datetime，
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

  const maxRangeStart = new Date(endDate.getTime() - MAX_RANGE_DAYS * 24 * 60 * 60 * 1000);
  if (startDate < maxRangeStart) {
    startDate = maxRangeStart;
  }

  const startKey = startDate.toISOString().split("T")[0];
  const endKey = endDate.toISOString().split("T")[0];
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
          date: agg.date.toISOString().split("T")[0],
          totalMessages: agg.totalMessages,
          chatMessages: agg.chatMessages,
          subscriptions: agg.subscriptions,
          cheers: agg.cheers,
        };
      });

      const activeDays = aggs.length;
      const avgMessagesPerStream =
        activeDays > 0 ? Math.round(summary.totalMessages / activeDays) : 0;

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
      const mostActiveDateStr = mostActive.date ? mostActive.date.toISOString().split("T")[0] : null;

      return {
        channelId,
        timeRange: {
          startDate: startDate.toISOString().split("T")[0],
          endDate: endDate.toISOString().split("T")[0],
        },
        summary: {
          totalMessages: summary.totalMessages,
          avgMessagesPerStream,
          mostActiveDate: mostActiveDateStr,
          mostActiveDateCount: mostActive.count,
          lastMessageAt: lastAggregate ? lastAggregate.date.toISOString().split("T")[0] : null,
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
    [`viewer:${viewerId}`, `channel:${channelId}`, CacheTags.VIEWER_MESSAGE_STATS]
  );
}
