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
import { hashLogId } from "../../utils/log-hash";
import { logger } from "../../utils/logger";
import { API_TIMEOUT_MS, withTimeout } from "../../utils/timeout.utils";

type LifetimeStatsWithChannel = Awaited<
  ReturnType<typeof lifetimeStatsAggregator.aggregateStatsWithChannel>
>;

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
    // 1. 查既有統計列。有列代表 channel 必定存在（FK），只有沒列時才查
    // channel，不存在就回 404，不進入彙總。
    const stored = await prisma.viewerChannelLifetimeStats.findUnique({
      where: { viewerId_channelId: { viewerId, channelId } },
      include: { channel: { select: CHANNEL_NAME_SELECT } },
    });
    const channel =
      stored?.channel ??
      (await prisma.channel.findUnique({
        where: { id: channelId },
        select: { id: true, ...CHANNEL_NAME_SELECT },
      }));
    if (!channel) {
      throw new LifetimeStatsChannelNotFoundError(channelId);
    }

    // 2. 不論有沒有既有列都重新彙總
    const stat = await this.aggregateCurrentStats(viewerId, channelId, stored);

    if (!stat) {
      // 仍然沒有資料代表該 viewer 與 channel 尚未建立有效統計，
      // 回傳帶頻道名的空標記，交由上層組空結構。沒有統計列就沒有
      // 排名母體，排名卡必須隱藏，否則上層補的佔位零值會被畫面
      // 讀成「前百分之百」的假排名。
      const masked = maskLifetimeStats(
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

  /**
   * 心跳與訊息 flush 只累加總量，日平均、活躍天數與連續天數只有彙總
   * 會更新，近 30/90 天與連續天數還會隨日期推移而變。讀取時必須重新
   * 彙總，否則同一頁的總時數是現值、其餘停在上次彙總（只靠每日 job
   * 最多落後約 26 小時）；列上沒有上次彙總時間，無法只挑過期的列。
   * 有既有列時，彙總失敗或 5 秒內沒完成就退回既有列，不讓整頁失敗：
   * 彙總要等該觀眾的寫入鎖，交易上限與瀏覽器請求逾時同為 15 秒，等到
   * 交易逾時才退回，瀏覽器已經斷線。沒有既有列可退就往上拋。
   */
  private async aggregateCurrentStats(
    viewerId: string,
    channelId: string,
    stored: LifetimeStatsWithChannel
  ): Promise<LifetimeStatsWithChannel> {
    const aggregation = lifetimeStatsAggregator.aggregateStatsWithChannel(viewerId, channelId);
    if (!stored) return aggregation;
    try {
      return await withTimeout(
        aggregation,
        API_TIMEOUT_MS.SHORT,
        "lifetime stats aggregation timed out"
      );
    } catch (error) {
      logger.warn(
        "ViewerLifetimeStats",
        `足跡統計重新彙總失敗，改回既有值 (viewer=${hashLogId(viewerId)})`,
        error
      );
      return stored;
    }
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
