-- PERF-7：刪除查詢用不到、只增加高頻寫入成本的索引，並為 clips 補複合索引。
-- 查證（repo 內全部查詢）：
-- * channels_lastLiveCheckAt_idx：lastLiveCheckAt 只被 select/寫入，
--   沒有任何 where/orderBy 用它；監控掃描走 isMonitored 複合索引。
-- * viewer_channel_lifetime_stats_viewerId_lastWatchedAt_idx：viewerId
--   前綴已被 unique(viewerId, channelId) 涵蓋；實際排序是
--   COALESCE(lastWatchedAt, followedAt, updatedAt) 表達式，此索引供不了。
-- * viewer_channel_summary_viewerId_isLive_idx：沒有查詢以 summary 的
--   isLive 篩選；viewerId 前綴已被 PK (viewerId, channelId) 涵蓋。
-- * clips：getStreamerClips 為 where streamerId + orderBy viewCount DESC,
--   id ASC，改複合索引 (streamerId, viewCount DESC, id)，取代原本的
--   streamerId、viewCount 兩個單欄索引（count/deleteMany 走前綴）。
-- 套用時機：待 VPS 套用（先在 VPS 套用 migration 再部署新碼；
-- CREATE/DROP INDEX 短暫鎖表，選離峰）。UD 的 migration 須先套用。
CREATE INDEX IF NOT EXISTS "clips_streamerId_viewCount_id_idx" ON "clips"("streamerId", "viewCount" DESC, "id");
DROP INDEX IF EXISTS "channels_lastLiveCheckAt_idx";
DROP INDEX IF EXISTS "viewer_channel_lifetime_stats_viewerId_lastWatchedAt_idx";
DROP INDEX IF EXISTS "viewer_channel_summary_viewerId_isLive_idx";
DROP INDEX IF EXISTS "clips_streamerId_idx";
DROP INDEX IF EXISTS "clips_viewCount_idx";
