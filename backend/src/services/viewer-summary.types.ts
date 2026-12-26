// 摘要型別自 modules/viewer 下移 services，
// jobs 與 modules 共用同一來源（viewer.types re-export 維持公開 API）。
import { z } from "zod";

// DTO 以 zod schema 為單一來源、型別由 schema 推導；
// 快取讀回（Redis JSON）用同一 schema 驗證，形狀不漂移。
export const followedChannelSchema = z.object({
  id: z.string(),
  channelName: z.string(),
  displayName: z.string(),
  avatarUrl: z.string(),
  category: z.string(),
  isLive: z.boolean(),
  viewerCount: z.number().nullable(),
  streamStartedAt: z.string().nullable(),
  followedAt: z.string().nullable(),
  tags: z.array(z.string()),
  lastWatched: z.string().nullable(),
  totalWatchMinutes: z.number(),
  messageCount: z.number(),
  isExternal: z.boolean(),
});
export type FollowedChannelResult = z.infer<typeof followedChannelSchema>;

// raw 聯集查詢列：boolean 欄位回 boolean、timestamp/date 回 Date。
export const viewerChannelSummaryRowSchema = z.object({
  viewerId: z.string(),
  channelId: z.string(),
  twitchChannelId: z.string().nullable(),
  channelName: z.string(),
  displayName: z.string(),
  avatarUrl: z.string(),
  category: z.string().nullable(),
  isLive: z.boolean(),
  viewerCount: z.number().nullable(),
  streamStartedAt: z.date().nullable(),
  lastWatched: z.date().nullable(),
  totalWatchMin: z.number(),
  messageCount: z.number(),
  isExternal: z.boolean(),
  followedAt: z.date().nullable(),
  updatedAt: z.date(),
});
export type ViewerChannelSummaryRow = z.infer<typeof viewerChannelSummaryRowSchema>;

export interface PersistableSummaryRow {
  channelId: string;
  channelName: string;
  displayName: string;
  avatarUrl: string;
  category: string | null;
  lastWatched: string | Date | null;
  totalWatchMin: number;
  messageCount: number;
  isExternal: boolean;
  followedAt: string | Date | null;
}

export interface ExistingSummaryRow {
  channelId: string;
  channelName: string;
  displayName: string;
  avatarUrl: string;
  category: string | null;
  lastWatched: Date | null;
  totalWatchMin: number;
  messageCount: number;
  isExternal: boolean;
  followedAt: Date | null;
  updatedAt: Date | null;
}
