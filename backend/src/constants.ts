/**
 * Centralized string constants for cache tags and write-guard keys.
 *
 * Keeping these in one file avoids typos, makes renaming trivial,
 * and lets grep find every usage site via the constant name.
 */

// ---------------------------------------------------------------------------
// Cache Keys — 訊息入口 lookup 快取。寫入端（viewer-message.repository）與
// 失效端（auth.service 登入、viewer.service 同意）必須共用同一份格式，
// 以前三處手抄 `lookup:viewer:` 字串，改一處漏一處就會讓 sentinel 失效
// 邏輯默默壞掉；cache-manager 也靠前綴判斷要不要記 key 世代。
// ---------------------------------------------------------------------------

export const VIEWER_LOOKUP_KEY_PREFIX = "lookup:viewer:";

export const CacheKeys = {
  viewerLookup: (twitchUserId: string) => `${VIEWER_LOOKUP_KEY_PREFIX}${twitchUserId}`,
  channelLookup: (channelName: string) => `lookup:channel:${channelName.toLowerCase()}`,
} as const;

// ---------------------------------------------------------------------------
// Cache Tags — used with getOrSetWithTags / invalidateByTag
// ---------------------------------------------------------------------------

export const CacheTags = {
  // Revenue
  REVENUE_BITS_AGG: "revenue:bits-agg",
  REVENUE_SUBSCRIPTIONS: "revenue:subscriptions",
  REVENUE_BITS: "revenue:bits",
  REVENUE_OVERVIEW: "revenue:overview",
  REVENUE_TOP_SUPPORTERS: "revenue:top-supporters",

  // Streamer public stats
  STREAMER_PUBLIC_GAME_STATS: "streamer:public-game-stats",
  STREAMER_PUBLIC_VIEWER_TRENDS: "streamer:public-viewer-trends",
  STREAMER_PUBLIC_STREAM_HOURLY: "streamer:public-stream-hourly",

  // Auth
  AUTH_TOKEN_VERSION: "auth:token-version",

  // Viewer
  VIEWER_STATS: "viewer:stats",
  VIEWER_CHANNELS: "viewer:channels",
  // AEK（rescore-2 #12）：全站共用直播中頻道快照，開關台/換遊戲只清此 tag，
  // 不再清所有觀眾的追蹤清單快取。
  LIVE_CHANNELS_SNAPSHOT: "channels:live-snapshot",
  VIEWER_BFF: "viewer:bff",
  VIEWER_MESSAGE_STATS: "viewer:message-stats",
  VIEWER_AUTH_SNAPSHOT: "viewer-auth-snapshot",
} as const;

// ---------------------------------------------------------------------------
// Stats ranges — shared cap for viewer statistics date ranges
// ---------------------------------------------------------------------------

/** 第 3 輪審查 M1：自訂日期範圍與 days 參數的上限（天數）共用，
 * 避免一端改、另一端漏。 */
export const MAX_STATS_RANGE_DAYS = 365;
// RI：原始訊息保留天數共用常數（聚合重建下限與 data-retention 清除須一致）
export const RAW_MESSAGE_RETENTION_DAYS = 90;

// ---------------------------------------------------------------------------
// Write Guard Keys — used with runWithWriteGuard (keyed mode)
// ---------------------------------------------------------------------------

export const WriteGuardKeys = {
  // Stream session lifecycle
  STREAM_SESSION_CREATE: "stream-session:create-session",
  STREAM_SESSION_END: "stream-session:end-session",
  STREAM_SESSION_UPDATE: "stream-session:update-session",

  // Cleanup / retention
  CLEANUP_HEARTBEAT_DEDUP: "cleanup-heartbeat-dedup:delete",
  DATA_RETENTION_DELETE: "data-retention:delete-messages",
  DATA_RETENTION_DOWNSAMPLE_METRICS: "data-retention:downsample-stream-metrics",

  // Live status updates
  LIVE_STATUS_CHECK_TIME: "update-live-status:check-time-only",
  LIVE_STATUS_BATCH_UPDATE: "update-live-status:batch-channel-update",
  LIVE_STATUS_UNCHANGED_CHECK: "update-live-status:unchanged-check-time",

  // Channel stats sync
  CHANNEL_STATS_RENAME: "channel-stats-sync:rename-channel",
  CHANNEL_STATS_DAILY_UPSERT: "channel-stats-sync:daily-stats-upsert",

  // Video sync
  SYNC_VIDEOS_UPSERT: "sync-videos:videos-upsert",
  SYNC_CLIPS_UPSERT: "sync-videos:clips-upsert",
  SYNC_VIDEOS_CLEANUP: "sync-videos:videos-cleanup",
  SYNC_VIEWER_VIDEOS: "sync-videos:viewer-videos",
  SYNC_VIEWER_CLIPS: "sync-videos:viewer-clips",
} as const;
