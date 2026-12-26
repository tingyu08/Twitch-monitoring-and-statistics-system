// viewer.service 拆分（rescore-2 #1）：公開與內部共用型別。
// 原 viewer.service.ts 改為薄 facade re-export 公開型別，呼叫端零修改。

export interface FollowedChannelResult {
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

export interface ViewerChannelSummaryRow {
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

export interface SummaryChannelSnapshot {
  channelId: string;
  isLive: boolean;
  viewerCount: number;
  streamStartedAt: Date | null;
  category: string;
}

export interface PersistableSummaryRow {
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

export interface ExistingSummaryRow {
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
