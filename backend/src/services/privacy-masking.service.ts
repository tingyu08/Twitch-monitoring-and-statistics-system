/**
 * 隱私顯示開關的讀取遮罩（純函式）。
 *
 * 八個衍生開關沒有獨立收集表，語意定案為「不再顯示」：原始收集
 * 由每日觀看時數、聊天訊息兩開關與暫停收集控制；關閉衍生開關時
 * 後端在快取外遮罩回傳值並以 hiddenSections 標示，前端只看
 * hiddenSections 決定隱藏區塊。遮罩值（0/[]/null）是佔位、不是
 * 真實數值，合約文件已註明。遮罩一律複製後修改：L1 快取回傳
 * 物件參照，直接改會污染快取裡的未遮罩原始資料。
 */
import type { CollectSettings } from "./privacy-consent.service";

export type HiddenSection =
  | "watchTimeDistribution"
  | "monthlyAggregates"
  | "interactions"
  | "interactionFrequency"
  | "badges"
  | "footprint"
  | "rankings"
  | "radar";

function clone<T>(value: T): T {
  return structuredClone(value);
}

interface LifetimeLike {
  lifetimeStats: {
    watchTime: {
      totalMinutes: number;
      totalHours: number;
      avgSessionMinutes: number;
      firstWatchedAt: Date | string | null;
      lastWatchedAt: Date | string | null;
    };
    messages: {
      totalMessages: number;
      chatMessages: number;
      subscriptions: number;
      cheers: number;
      totalBits: number;
    };
    loyalty: {
      trackingDays: number;
      longestStreakDays: number;
      currentStreakDays: number;
    };
    activity: {
      activeDaysLast30: number;
      activeDaysLast90: number;
      mostActiveMonth: string | null;
      mostActiveMonthCount: number;
    };
    rankings: { watchTimePercentile: number; messagePercentile: number };
  } | null;
  badges?: unknown[];
  radarScores?: Record<string, number>;
}

export function maskLifetimeStats<T extends LifetimeLike>(
  result: T,
  settings: CollectSettings
): T & { hiddenSections: HiddenSection[] } {
  const masked = clone(result);
  const hidden: HiddenSection[] = [];
  if (!settings.collectFootprintData) {
    // 足跡開關優先於其他足跡卡開關：整包遮罩，只留頻道名等外層欄位。
    if (masked.lifetimeStats) {
      masked.lifetimeStats = {
        watchTime: {
          totalMinutes: 0,
          totalHours: 0,
          avgSessionMinutes: 0,
          firstWatchedAt: null,
          lastWatchedAt: null,
        },
        messages: { totalMessages: 0, chatMessages: 0, subscriptions: 0, cheers: 0, totalBits: 0 },
        loyalty: { trackingDays: 0, longestStreakDays: 0, currentStreakDays: 0 },
        activity: {
          activeDaysLast30: 0,
          activeDaysLast90: 0,
          mostActiveMonth: null,
          mostActiveMonthCount: 0,
        },
        rankings: { watchTimePercentile: 0, messagePercentile: 0 },
      };
    }
    masked.badges = [];
    if (masked.radarScores) {
      for (const key of Object.keys(masked.radarScores)) masked.radarScores[key] = 0;
    }
    return { ...masked, hiddenSections: ["footprint"] };
  }
  const stats = masked.lifetimeStats;
  if (stats) {
    if (!settings.collectMonthlyAggregates) {
      stats.activity.mostActiveMonth = null;
      stats.activity.mostActiveMonthCount = 0;
      hidden.push("monthlyAggregates");
    }
    if (!settings.collectInteractions) {
      stats.messages.subscriptions = 0;
      stats.messages.cheers = 0;
      stats.messages.totalBits = 0;
      hidden.push("interactions");
    }
    if (!settings.collectRankings) {
      stats.rankings.watchTimePercentile = 0;
      stats.rankings.messagePercentile = 0;
      hidden.push("rankings");
    }
  }
  if (!settings.collectBadgeProgress) {
    masked.badges = [];
    hidden.push("badges");
  }
  if (!settings.collectRadarAnalysis && masked.radarScores) {
    for (const key of Object.keys(masked.radarScores)) masked.radarScores[key] = 0;
    hidden.push("radar");
  }
  return { ...masked, hiddenSections: hidden };
}

interface MessageStatsLike {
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

export function maskMessageStats<T extends MessageStatsLike>(
  result: T,
  settings: CollectSettings
): T & { hiddenSections: HiddenSection[] } {
  const masked = clone(result);
  const hidden: HiddenSection[] = [];
  if (!settings.collectInteractions) {
    masked.interactionBreakdown.subscriptions = 0;
    masked.interactionBreakdown.cheers = 0;
    masked.interactionBreakdown.giftSubs = 0;
    masked.interactionBreakdown.raids = 0;
    masked.interactionBreakdown.totalBits = 0;
    for (const day of masked.dailyBreakdown) {
      day.subscriptions = 0;
      day.cheers = 0;
    }
    hidden.push("interactions");
  }
  if (!settings.collectInteractionFrequency) {
    masked.summary.avgMessagesPerStream = 0;
    masked.summary.mostActiveDate = null;
    masked.summary.mostActiveDateCount = 0;
    for (const day of masked.dailyBreakdown) {
      day.totalMessages = 0;
      day.chatMessages = 0;
      day.subscriptions = 0;
      day.cheers = 0;
    }
    hidden.push("interactionFrequency");
  }
  return { ...masked, hiddenSections: hidden };
}

interface ChannelStatsLike {
  dailyStats: Array<{
    date: string;
    watchHours: number;
    messageCount: number;
    emoteCount: number;
  }>;
}

export function maskChannelStats<T extends ChannelStatsLike>(
  result: T,
  settings: CollectSettings
): T & { hiddenSections: HiddenSection[] } {
  const masked = clone(result);
  const hidden: HiddenSection[] = [];
  if (!settings.collectWatchTimeDistribution) {
    for (const day of masked.dailyStats) day.watchHours = 0;
    hidden.push("watchTimeDistribution");
  }
  if (!settings.collectInteractionFrequency) {
    for (const day of masked.dailyStats) day.messageCount = 0;
    hidden.push("interactionFrequency");
  }
  return { ...masked, hiddenSections: hidden };
}
