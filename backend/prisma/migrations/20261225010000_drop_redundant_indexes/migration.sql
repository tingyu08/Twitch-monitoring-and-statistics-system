-- 第 6 輪審查 UD（code review 缺點：移除多餘索引）：以下 8 個單欄索引的最左前綴
-- 已被複合 unique/PK/index 涵蓋，刪除只減少寫入成本，FK 查詢仍有前導索引可用。
-- 套用時機：先在 VPS 套用 migration 再部署新碼（DROP 短暫鎖表，選離峰）。
DROP INDEX IF EXISTS "viewer_channel_daily_stats_viewerId_idx";
DROP INDEX IF EXISTS "viewer_channel_message_daily_aggs_viewerId_idx";
DROP INDEX IF EXISTS "twitch_tokens_ownerType_idx";
DROP INDEX IF EXISTS "user_follows_userId_idx";
DROP INDEX IF EXISTS "viewer_channel_lifetime_stats_viewerId_idx";
DROP INDEX IF EXISTS "viewer_dashboard_layouts_viewerId_idx";
DROP INDEX IF EXISTS "subscription_snapshots_streamerId_idx";
DROP INDEX IF EXISTS "cheer_daily_agg_streamerId_idx";
