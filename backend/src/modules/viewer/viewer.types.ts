// viewer.service 拆分：公開與內部共用型別。
// 摘要型別下移 services/viewer-summary.types，本檔 re-export。

export {
  followedChannelSchema,
  type ExistingSummaryRow,
  type FollowedChannelResult,
  type FollowedChannelResult as FollowedChannel,
  type PersistableSummaryRow,
  type ViewerChannelSummaryRow,
} from "../../services/viewer-summary.types";

import { z } from "zod";

// DTO 以 zod schema 為單一來源、型別由 schema 推導；
// 快取讀回（Redis JSON）用同一 schema 驗證，形狀不漂移。
export const viewerDailyStatSchema = z.object({
  date: z.string(),
  watchHours: z.number(),
  messageCount: z.number(),
  emoteCount: z.number(),
});
export type ViewerDailyStat = z.infer<typeof viewerDailyStatSchema>;

export const viewerChannelInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
  avatarUrl: z.string(),
  isLive: z.boolean(),
  totalWatchHours: z.number(),
  totalMessages: z.number(),
  lastWatched: z.string(),
});
export type ViewerChannelInfo = z.infer<typeof viewerChannelInfoSchema>;

export const viewerChannelStatsSummarySchema = z.object({
  totalWatchHours: z.number(),
  totalMessages: z.number(),
  totalEmotes: z.number(),
  /** 範圍內 watchSeconds > 0 的天數 */
  sessionCount: z.number(),
  averageWatchMinutesPerDay: z.number(),
  /** 範圍內第一個有觀看的日期（YYYY-MM-DD），無資料為空字串 */
  firstWatchDate: z.string(),
  lastWatchDate: z.string(),
});
export type ViewerChannelStatsSummary = z.infer<typeof viewerChannelStatsSummarySchema>;

export const viewerChannelStatsResponseSchema = z.object({
  dailyStats: z.array(viewerDailyStatSchema),
  timeRange: z.object({
    startDate: z.string(),
    endDate: z.string(),
    days: z.number(),
  }),
  channel: viewerChannelInfoSchema.nullable().exactOptional(),
  // 以原始 watchSeconds 計算的摘要（見 getChannelStats）
  summary: viewerChannelStatsSummarySchema,
});
export type ViewerChannelStatsResponse = z.infer<typeof viewerChannelStatsResponseSchema>;
