/**
 * DB String 狀態／來源欄位的集中常數。
 *
 * schema.prisma 這些欄位維持 String（不用 Prisma enum：改型別會讓
 * 非法舊值在 migration cast 時整支失敗）；DB 層由 migration
 * 20261226020000_add_db_value_check_constraints 的 CHECK 約束強制
 * 值集合，Prisma 型別本身仍是 string，as const
 * 聯集保護寫入／比較處。
 * schema 註解格式固定為 `// GroupName: "a" | "b"`，由
 * __tests__/db-values.test.ts 比對集合相等，並重放全部 migration
 * 解析 CHECK 最終定義與常數比對，避免任一邊漂移。
 *
 * 新增值：先用新的 migration 放寬 CHECK（DROP 後以新集合 ADD，
 * 寫法比照 20261226020000）再部署寫入新值的程式，順序反了寫入
 * 會被約束擋下並回滾交易。移除值：先部署不再寫入的程式、確認
 * 既有列已無該值，再用新 migration 收緊。不要改已套用的
 * migration 檔（checksum 不符）。
 *
 * 例外：DataRetentionAction 與 PrivacyAuditAction 刻意不加 CHECK
 * （理由見 20261226020000 檔頭：無依它分支的邏輯，約束錯會讓
 * 刪帳/同意/匯出交易回滾）；videos.type 是 Twitch API 原樣寫入
 * 的外部值集合，同樣不加。這三處只靠本檔常數與 schema 註解鎖定。
 *
 * 數值欄位範圍：NUMERIC_RANGE_CHECKS 是
 * migration 20261226030000_add_numeric_range_check_constraints
 * 的單一來源（61 欄、20 表，每欄一個 <table>_<column>_check）；
 * 沒列入的數值欄位在 NUMERIC_RANGE_EXCLUSIONS 附理由。
 * db-values.test.ts 解析 schema 全部 Int/Float 欄位，要求每欄
 * 恰在兩清單之一，新增數值欄位時必須做決定。放寬範圍：先用新
 * migration 放寬 CHECK 再部署寫入新範圍的程式（順序同上）。
 */

export const ChannelSource = {
  PLATFORM: "platform",
  EXTERNAL: "external",
} as const;
export type ChannelSourceValue = (typeof ChannelSource)[keyof typeof ChannelSource];

export const DailyStatSource = {
  CHAT: "chat",
  MESSAGE: "message",
  EXTENSION: "extension",
} as const;
export type DailyStatSourceValue = (typeof DailyStatSource)[keyof typeof DailyStatSource];

// 值是訊息去重鍵的一部分，必須逐字不變
export const MessageType = {
  CHAT: "CHAT",
  SUBSCRIPTION: "SUBSCRIPTION",
  CHEER: "CHEER",
  GIFT_SUBSCRIPTION: "GIFT_SUBSCRIPTION",
  RAID: "RAID",
} as const;
export type MessageTypeValue = (typeof MessageType)[keyof typeof MessageType];

// TwitchToken.ownerType 與 UserFollow.userType 共用（follow-sync 把同一個
// 值同時寫進兩邊）；不要併入 JWT role。ownerType 現行只寫 streamer。
export const AccountType = {
  STREAMER: "streamer",
  VIEWER: "viewer",
} as const;
export type AccountTypeValue = (typeof AccountType)[keyof typeof AccountType];

export const TokenStatus = {
  ACTIVE: "active",
  EXPIRED: "expired",
  REVOKED: "revoked",
  INVALID: "invalid",
} as const;
export type TokenStatusType = (typeof TokenStatus)[keyof typeof TokenStatus];

/**
 * DB status 欄是 String，CHECK 約束在舊資料非法時只發
 * WARNING 不建約束（migration 20261226020000），讀回值不可 cast
 * 成 TokenStatusType，一律經此守衛收窄。
 */
export function isTokenStatus(value: string): value is TokenStatusType {
  return (Object.values(TokenStatus) as string[]).includes(value);
}

export const DeletionRequestStatus = {
  PENDING: "pending",
  EXECUTING: "executing",
  CANCELLED: "cancelled",
  EXECUTED: "executed",
} as const;
export type DeletionRequestStatusValue =
  (typeof DeletionRequestStatus)[keyof typeof DeletionRequestStatus];

export const ExportJobStatus = {
  PENDING: "pending",
  PROCESSING: "processing",
  COMPLETED: "completed",
  FAILED: "failed",
  EXPIRED: "expired",
} as const;
export type ExportJobStatusValue = (typeof ExportJobStatus)[keyof typeof ExportJobStatus];

// auto_archive／auto_delete 從未有寫入處，已自 schema 註解移除。
// 本組與 PrivacyAuditAction 刻意不加 DB CHECK（見檔頭例外）。
export const DataRetentionAction = {
  USER_DELETE: "user_delete",
  USER_CANCEL: "user_cancel",
} as const;
export type DataRetentionActionValue =
  (typeof DataRetentionAction)[keyof typeof DataRetentionAction];

export const PrivacyAuditAction = {
  CONSENT_UPDATED: "consent_updated",
  CONSENT_ACCEPTED: "consent_accepted",
  CONSENT_RECORDED: "consent_recorded",
  COLLECTION_PAUSED: "collection_paused",
  COLLECTION_RESUMED: "collection_resumed",
  DATA_EXPORTED: "data_exported",
  DELETION_REQUESTED: "deletion_requested",
  DELETION_CANCELLED: "deletion_cancelled",
  ACCOUNT_DELETED: "account_deleted",
} as const;
export type PrivacyAuditActionValue = (typeof PrivacyAuditAction)[keyof typeof PrivacyAuditAction];

export const HourlyStatRange = {
  DAYS_7: "7d",
  DAYS_30: "30d",
  DAYS_90: "90d",
} as const;
export type HourlyStatRangeValue = (typeof HourlyStatRange)[keyof typeof HourlyStatRange];

/**
 * 心跳單段秒數上限（秒）。extension.schema 的 zod max、
 * heartbeat-ingest 的防禦檢查與 dedup 重疊查詢下界
 * （minStartMs - 上限）共用此常數：超過上限的列會被重疊查詢
 * 漏掉而重複計時，所以 DB CHECK 也以此為上限。docs 的
 * openapi.yaml 是 YAML 無法引用常數，由 db-values.test.ts
 * 斷言兩者相等。放寬時先套 migration 放寬 CHECK，否則心跳
 * flush 會被約束擋下。
 */
export const MAX_HEARTBEAT_DURATION_SECONDS = 3600;

export interface NumericRangeCheck {
  table: string;
  column: string;
  kind: "int" | "float";
  min: number;
  max: number | null;
  /** Float 無上限時為 true：CHECK 寫 < 'Infinity'::float8 一併擋 NaN */
  finite: boolean;
}

function intRange(
  table: string,
  column: string,
  min = 0,
  max: number | null = null
): NumericRangeCheck {
  return { table, column, kind: "int", min, max, finite: false };
}

function floatRange(
  table: string,
  column: string,
  min = 0,
  max: number | null = null
): NumericRangeCheck {
  // 無上限的 Float 必須 finite：PostgreSQL 視 NaN 大於所有值，
  // 單寫 >= min 會放行 NaN。有上限時 NaN/Infinity 自然不通過。
  return { table, column, kind: "float", min, max, finite: max === null };
}

/** 約束名由表與欄位推導，不手寫（最長 57 字元，低於 PG 的 63 上限） */
export function numericRangeConstraintName(table: string, column: string): string {
  return `${table}_${column}_check`;
}

/**
 * 數值範圍 CHECK 清單。上限只加定義性邊界（dayOfWeek、
 * hour、百分位、心跳秒數）；activeDaysLast30/90 不加上限
 * （窗口定義曾改且現行程式可能算出 31，理由見 migration
 * 檔頭），其餘計數只加非負。順序與 migration 的表順序一致
 * （大表先行），stream_sessions 的 durationSeconds 在
 * migration 是獨立交易（歷史負時長），清單中與同表並列。
 */
export const NUMERIC_RANGE_CHECKS: readonly NumericRangeCheck[] = [
  intRange("viewer_channel_messages", "bitsAmount"),
  intRange("viewer_channel_daily_stats", "watchSeconds"),
  intRange("viewer_channel_daily_stats", "messageCount"),
  intRange("viewer_channel_daily_stats", "emoteCount"),
  intRange("viewer_channel_message_daily_aggs", "totalMessages"),
  intRange("viewer_channel_message_daily_aggs", "chatMessages"),
  intRange("viewer_channel_message_daily_aggs", "subscriptions"),
  intRange("viewer_channel_message_daily_aggs", "cheers"),
  intRange("viewer_channel_message_daily_aggs", "giftSubs"),
  intRange("viewer_channel_message_daily_aggs", "raids"),
  intRange("viewer_channel_message_daily_aggs", "totalBits"),
  intRange("stream_metrics", "viewerCount"),
  intRange("stream_metrics", "chatCount"),
  intRange("stream_sessions", "avgViewers"),
  intRange("stream_sessions", "peakViewers"),
  intRange("stream_sessions", "durationSeconds"),
  intRange("channel_daily_stats", "streamSeconds"),
  intRange("channel_daily_stats", "streamCount"),
  intRange("channel_daily_stats", "avgViewers"),
  intRange("channel_daily_stats", "peakViewers"),
  intRange("channel_daily_stats", "subsTotal"),
  intRange("viewer_channel_lifetime_stats", "totalWatchTimeMinutes"),
  intRange("viewer_channel_lifetime_stats", "totalSessions"),
  intRange("viewer_channel_lifetime_stats", "avgSessionMinutes"),
  intRange("viewer_channel_lifetime_stats", "totalMessages"),
  intRange("viewer_channel_lifetime_stats", "totalChatMessages"),
  intRange("viewer_channel_lifetime_stats", "totalSubscriptions"),
  intRange("viewer_channel_lifetime_stats", "totalCheers"),
  intRange("viewer_channel_lifetime_stats", "totalBits"),
  intRange("viewer_channel_lifetime_stats", "trackingDays"),
  intRange("viewer_channel_lifetime_stats", "longestStreakDays"),
  intRange("viewer_channel_lifetime_stats", "currentStreakDays"),
  intRange("viewer_channel_lifetime_stats", "activeDaysLast30"),
  intRange("viewer_channel_lifetime_stats", "activeDaysLast90"),
  intRange("viewer_channel_lifetime_stats", "mostActiveMonthCount"),
  floatRange("viewer_channel_lifetime_stats", "watchTimePercentile", 0, 100),
  floatRange("viewer_channel_lifetime_stats", "messagePercentile", 0, 100),
  intRange("channels", "currentViewerCount"),
  intRange("viewer_channel_summary", "viewerCount"),
  intRange("viewer_channel_summary", "totalWatchMin"),
  intRange("viewer_channel_summary", "messageCount"),
  intRange("channel_hourly_stats", "dayOfWeek", 0, 6),
  intRange("channel_hourly_stats", "hour", 0, 23),
  floatRange("channel_hourly_stats", "totalHours"),
  intRange("extension_heartbeat_dedups", "durationSeconds", 1, MAX_HEARTBEAT_DURATION_SECONDS),
  intRange("twitch_tokens", "failureCount"),
  intRange("listener_instances", "channelCount"),
  intRange("videos", "viewCount"),
  intRange("clips", "viewCount"),
  floatRange("clips", "duration"),
  intRange("viewer_channel_videos", "viewCount"),
  intRange("viewer_channel_clips", "viewCount"),
  floatRange("viewer_channel_clips", "duration"),
  intRange("subscription_snapshots", "tier1Count"),
  intRange("subscription_snapshots", "tier2Count"),
  intRange("subscription_snapshots", "tier3Count"),
  intRange("subscription_snapshots", "totalSubscribers"),
  floatRange("subscription_snapshots", "estimatedRevenue"),
  intRange("cheer_events", "bits"),
  intRange("cheer_daily_agg", "totalBits"),
  intRange("cheer_daily_agg", "eventCount"),
];

/** 刻意不加數值範圍 CHECK 的欄位（AAD 盤點結論，附理由） */
export const NUMERIC_RANGE_EXCLUSIONS: readonly {
  table: string;
  column: string;
  reason: string;
}[] = [
  {
    table: "viewers",
    column: "tokenVersion",
    reason: "版本號，程式只比相等，負值本身不代表錯誤，且位在 auth 路徑",
  },
  {
    table: "viewers",
    column: "consentVersion",
    reason: "版本號，程式只比相等，負值本身不代表錯誤，且位在 auth 路徑",
  },
  {
    table: "refresh_token_families",
    column: "generation",
    reason: "版本號，程式只比代差，負值本身不代表錯誤，且位在 auth 路徑",
  },
  {
    table: "channel_daily_stats",
    column: "subsDelta",
    reason: "LAG 差值，訂閱減少時合法為負",
  },
];
