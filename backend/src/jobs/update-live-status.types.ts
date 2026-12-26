import type { Prisma } from "@prisma/client";

// select 單一來源，列型別由 Prisma 推導（nullability 跟
// schema 走），repository 不再 as 斷言遮住漂移。
export const monitoredChannelSelect = {
  id: true,
  twitchChannelId: true,
  channelName: true,
  isLive: true,
  lastLiveCheckAt: true,
  currentViewerCount: true,
  currentTitle: true,
  currentGameName: true,
  currentStreamStartedAt: true,
} satisfies Prisma.ChannelSelect;

export type MonitoredChannelRow = Prisma.ChannelGetPayload<{
  select: typeof monitoredChannelSelect;
}>;

export type ChangedChannelUpdate = {
  channelId: string;
  channelName: string;
  twitchId: string;
  wasLive: boolean;
  isLive: boolean;
  firstCheck: boolean;
  /** 轉換前 DB 的 currentStreamStartedAt（下播時 startedAt 為 null，前一場開台時間靠此欄） */
  previousStartedAt: Date | null;
  viewerCount: number;
  title: string;
  gameName: string;
  startedAt: Date | null;
};

export type LiveChannelUpdate = {
  channelId: string;
  twitchId: string;
  viewerCount: number;
  title: string;
  gameName: string;
  startedAt: Date | null;
};

export type MergedChannelUpdate = {
  twitchId: string;
  isLive?: boolean;
  viewerCount: number;
  title: string;
  gameName: string;
  startedAt: Date | null;
};

export type HelixStreamSnapshot = {
  userId: string;
  viewerCount: number;
  title: string;
  gameName: string;
  startedAt: Date;
};

/** 本輪唯讀設定（WP：與可變狀態分開，避免 context 掩蓋資料流） */
export type LiveStatusRunConfig = {
  now: Date;
  adaptiveSlowPollGroups: number;
  slowPollIndex: number;
};

/** 本輪可變狀態：processLiveStatusBatch 修改，invalidateFollowedChannelsListIfDirty 清 dirty */
export type LiveStatusRunState = {
  checkUpdateBudget: number;
  followedChannelsListDirty: boolean;
  updateSuccessCount: number;
  updateFailCount: number;
  totalChangedUpdates: number;
  liveCount: number;
  offlineCount: number;
  onlineChanges: number;
  offlineChanges: number;
  skippedBatchCount: number;
  /** 整批查詢/處理失敗跳過的頻道數（skippedBatchCount 是批數） */
  skippedChannelCount: number;
  /** 記憶體超限 break 未寫入的頻道數，不可算成功 */
  memorySkippedCount: number;
  lastError: unknown;
};

/**
 * channels_list（追蹤頻道列表）是否需要失效。
 * 只有開播/下播、標題、遊戲、開播時間（換場）變動才算；單純 viewerCount
 * 變動不算——活躍頻道幾乎每分鐘都在變，以前因此每輪都把全部 viewer 的
 * channels_list 清光。列表上的觀眾數靠快取 TTL（CacheTTL.MEDIUM 3 分鐘，
 * adaptive 下更短）更新，即時數字另有 WebSocket channel.update 推播。
 */
