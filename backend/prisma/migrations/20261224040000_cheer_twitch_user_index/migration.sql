-- SV：SN 改以 twitchUserId 分組，索引跟上
DROP INDEX IF EXISTS "cheer_events_streamerId_userName_isAnonymous_idx";
CREATE INDEX IF NOT EXISTS "cheer_events_twitchUserId_streamerId_cheeredAt_idx" ON "cheer_events"("twitchUserId", "streamerId", "cheeredAt");
