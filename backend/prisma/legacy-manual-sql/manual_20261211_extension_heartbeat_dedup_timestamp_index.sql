-- 第 1 輪審查 #6：heartbeat dedup 區間聯集查詢用
-- flushHeartbeatBuffer 在 transaction 內查既有 dedup 區間：
-- WHERE ("viewerId","channelId") IN (...) AND "heartbeatTimestamp" 在重疊範圍內。
-- 舊索引 (viewerId, channelId) 是新索引的前綴，改成三欄後舊索引多餘，直接取代。
-- 部署時套用（本檔案僅為 migration 記錄，不會自動執行）。
DROP INDEX IF EXISTS "extension_heartbeat_dedups_viewerId_channelId_idx";
CREATE INDEX IF NOT EXISTS "extension_heartbeat_dedups_viewerId_channelId_heartbeatTimestamp_idx" ON "extension_heartbeat_dedups"("viewerId", "channelId", "heartbeatTimestamp");
