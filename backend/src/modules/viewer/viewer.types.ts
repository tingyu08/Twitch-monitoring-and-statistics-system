// viewer.service 拆分：公開與內部共用型別。
// 摘要型別下移 services/viewer-summary.types，本檔 re-export。

export type {
  ExistingSummaryRow,
  FollowedChannelResult,
  FollowedChannelResult as FollowedChannel,
  PersistableSummaryRow,
  ViewerChannelSummaryRow,
} from "../../services/viewer-summary.types";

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
