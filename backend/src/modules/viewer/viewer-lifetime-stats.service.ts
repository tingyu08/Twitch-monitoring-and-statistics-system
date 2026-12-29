import { prisma } from "../../db/prisma";
import { badgeService } from "../../services/badge.service";
import { lifetimeStatsAggregator } from "../../services/lifetime-stats-aggregator.service";
import type { ViewerChannelLifetimeStats } from "@prisma/client";
import { LifetimeStatsChannelNotFoundError } from "./viewer-lifetime-stats.errors";
import {
  privacyConsentService,
  type CollectSettings,
} from "../../services/privacy-consent.service";
import { maskLifetimeStats } from "../../services/privacy-masking.service";

// Channel 沒有顯示名稱欄位，要經 streamer 取得
const CHANNEL_NAME_SELECT = {
  channelName: true,
  streamer: { select: { displayName: true } },
} as const;

/**
 * 顯示名稱必須與清單頁同口徑（viewer-summary-read.repository）：有實況主列
 * 用其 displayName，沒有才退回 Twitch 帳號，否則同一頻道兩頁名稱不同。
 */
function channelDisplayName(channel: {
  channelName: string;
  streamer: { displayName: string } | null;
}): string {
  return channel.streamer?.displayName || channel.channelName;
}

export class ViewerLifetimeStatsService {
  async getStats(viewerId: string, channelId: string, settings?: CollectSettings) {
    const collect = settings ?? (await privacyConsentService.getCollectSettings(viewerId));
    if (!collect.collectFootprintData) {
      // 足跡停用：保留頻道存在檢查與頻道名，不觸發彙總、不回數值。
      const channel = await prisma.channel.findUnique({
        where: { id: channelId },
        select: { id: true, ...CHANNEL_NAME_SELECT },
      });
      if (!channel) {
        throw new LifetimeStatsChannelNotFoundError(channelId);
      }
      return maskLifetimeStats(
        {
          channelId,
          channelName: channel.channelName,
          channelDisplayName: channelDisplayName(channel),
          lifetimeStats: null as null,
          badges: [],
          radarScores: {
            watchTime: 0,
            interaction: 0,
            loyalty: 0,
            activity: 0,
            contribution: 0,
            community: 0,
          },
        },
        collect
      );
    }
    // 1. 先查詢已彙總的 lifetime stats
    let stat = await prisma.viewerChannelLifetimeStats.findUnique({
      where: { viewerId_channelId: { viewerId, channelId } },
      include: { channel: { select: CHANNEL_NAME_SELECT } },
    });

    // 2. 如果沒有資料，首次訪問時即時觸發彙總
    // 已有彙總列代表 channel 必定存在（FK），只有沒列時才查 channel，
    // 不存在就回 404，不進入彙總。
    let emptyNames = { channelName: "", channelDisplayName: "" };
    if (!stat) {
      const channel = await prisma.channel.findUnique({
        where: { id: channelId },
        // 無統計時空結構也要帶真實頻道名，不要回空字串
        select: { id: true, ...CHANNEL_NAME_SELECT },
      });
      if (!channel) {
        throw new LifetimeStatsChannelNotFoundError(channelId);
      }
      emptyNames = {
        channelName: channel.channelName,
        channelDisplayName: channelDisplayName(channel),
      };
      stat = await lifetimeStatsAggregator.aggregateStatsWithChannel(viewerId, channelId);
    } else if (stat.trackingDays === 0 || stat.mostActiveMonth === null) {
      // heartbeat / 訊息 flush 的增量 INSERT 只寫總量，trackingDays、
      // streak、activeDays、mostActiveMonth 等留 0/NULL，要等每日 job 才補齊（最多約 26 小時）。
      // 列存在但未完整彙總時就地彙總一次；有任何活動日的彙總結果 trackingDays >= 1 且
      // mostActiveMonth 非 NULL，之後讀取直接命中，不會每次重算。
      stat = await lifetimeStatsAggregator.aggregateStatsWithChannel(viewerId, channelId);
    }

    if (!stat) {
      // 仍然沒有資料代表該 viewer 與 channel 尚未建立有效統計，
      // 回傳帶頻道名的空標記，交由上層組空結構。沒有統計列就沒有
      // 排名母體，排名卡必須隱藏，否則上層補的佔位零值會被畫面
      // 讀成「前百分之百」的假排名。
      const masked = maskLifetimeStats(
        {
          channelId,
          ...emptyNames,
          lifetimeStats: null as null,
          badges: [],
          radarScores: {
            watchTime: 0,
            interaction: 0,
            loyalty: 0,
            activity: 0,
            contribution: 0,
            community: 0,
          },
        },
        collect
      );
      if (!masked.hiddenSections.includes("rankings")) {
        masked.hiddenSections.push("rankings");
      }
      return { ...masked, lifetimeStats: null as null };
    }

    // 3. 計算徽章
    const badges = badgeService.checkBadges(stat);

    // 4. 計算雷達圖分數
    const radarScores = this.calculateRadarScores(stat);

    const masked = maskLifetimeStats(
      {
        channelId: stat.channelId,
        channelName: stat.channel.channelName,
        channelDisplayName: channelDisplayName(stat.channel),
        lifetimeStats: {
          watchTime: {
            totalMinutes: stat.totalWatchTimeMinutes,
            totalHours: Math.floor(stat.totalWatchTimeMinutes / 60),
            avgSessionMinutes: stat.avgSessionMinutes,
            firstWatchedAt: stat.firstWatchedAt,
            lastWatchedAt: stat.lastWatchedAt,
          },
          messages: {
            totalMessages: stat.totalMessages,
            chatMessages: stat.totalChatMessages,
            subscriptions: stat.totalSubscriptions,
            cheers: stat.totalCheers,
            totalBits: stat.totalBits,
          },
          loyalty: {
            trackingDays: stat.trackingDays,
            longestStreakDays: stat.longestStreakDays,
            currentStreakDays: stat.currentStreakDays,
          },
          activity: {
            activeDaysLast30: stat.activeDaysLast30,
            activeDaysLast90: stat.activeDaysLast90,
            mostActiveMonth: stat.mostActiveMonth,
            mostActiveMonthCount: stat.mostActiveMonthCount,
          },
          rankings: {
            watchTimePercentile: stat.watchTimePercentile || 0,
            messagePercentile: stat.messagePercentile || 0,
          },
        },
        badges,
        radarScores,
      },
      collect
    );
    // 百分位尚未計算、或排名母體不足兩人而留空值時，畫面不可
    // 顯示「前百分之百」假值：比照排名關閉隱藏卡片，值維持佔位零。
    if (
      (stat.watchTimePercentile === null || stat.messagePercentile === null) &&
      !masked.hiddenSections.includes("rankings")
    ) {
      masked.hiddenSections.push("rankings");
    }
    return masked;
  }

  private calculateRadarScores(stats: ViewerChannelLifetimeStats) {
    // 1. 觀看時長（滿分 500 小時）
    const watchTimeScore = Math.min(100, (stats.totalWatchTimeMinutes / 60 / 500) * 100);

    // 2. 互動頻率（滿分 2000 則留言）
    const interactionScore = Math.min(100, (stats.totalMessages / 2000) * 100);

    // 3. 忠誠度（滿分 365 天）
    const loyaltyScore = Math.min(100, (stats.trackingDays / 365) * 100);

    // 4. 活躍度（最近 30 天活躍天數 / 30）
    const activityScore = Math.min(100, (stats.activeDaysLast30 / 30) * 100);

    // 5. 贊助貢獻（滿分 10000 Bits）
    const contributionScore = Math.min(100, (stats.totalBits / 10000) * 100);

    // 6. 社群參與（以總訂閱次數近似 months / 12 的概念）
    const communityScore = Math.min(100, (stats.totalSubscriptions / 12) * 100);

    return {
      watchTime: Math.round(watchTimeScore),
      interaction: Math.round(interactionScore),
      loyalty: Math.round(loyaltyScore),
      activity: Math.round(activityScore),
      contribution: Math.round(contributionScore),
      community: Math.round(communityScore),
    };
  }
}

export const viewerLifetimeStatsService = new ViewerLifetimeStatsService();
