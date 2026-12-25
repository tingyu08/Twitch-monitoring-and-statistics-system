/**
 * DB String 狀態／來源欄位的集中常數（第 6 輪審查 VW / TYP-5）。
 *
 * schema.prisma 這些欄位仍是 String（enum／CHECK migration 需先盤點
 * 正式資料的既有值與鎖表影響，留待後續評估）；as const 聯集只保護
 * 有改用常數的寫入／比較處，Prisma 型別本身仍是 string。
 * schema 註解格式固定為 `// GroupName: "a" | "b"`，由
 * __tests__/db-values.test.ts 比對集合相等，避免註解再漂移。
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

// auto_archive／auto_delete 從未有寫入處，已自 schema 註解移除；
// 若正式資料有歷史列，補 CHECK 前須先盤點。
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
