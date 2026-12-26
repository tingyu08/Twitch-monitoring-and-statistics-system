// AEQ（rescore-2 #58）：摘要型別自 modules/viewer 下移 services，
// jobs 與 modules 共用同一來源（viewer.types re-export 維持公開 API）。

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
