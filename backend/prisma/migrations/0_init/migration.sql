-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "streamers" (
    "id" TEXT NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "avatarUrl" TEXT,
    "email" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "streamers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "viewers" (
    "id" TEXT NOT NULL,
    "twitchUserId" TEXT NOT NULL,
    "displayName" TEXT,
    "avatarUrl" TEXT,
    "tokenVersion" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "isAnonymized" BOOLEAN NOT NULL DEFAULT false,
    "anonymizedAt" TIMESTAMP(3),
    "collectionPaused" BOOLEAN NOT NULL DEFAULT false,
    "consentedAt" TIMESTAMP(3),
    "consentVersion" INTEGER,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "viewers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channels" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT,
    "twitchChannelId" TEXT NOT NULL,
    "channelName" TEXT NOT NULL,
    "channelUrl" TEXT,
    "isMonitored" BOOLEAN NOT NULL DEFAULT true,
    "isLive" BOOLEAN NOT NULL DEFAULT false,
    "currentViewerCount" INTEGER DEFAULT 0,
    "currentStreamStartedAt" TIMESTAMP(3),
    "currentGameName" TEXT,
    "currentTitle" TEXT,
    "lastLiveCheckAt" TIMESTAMP(3),
    "source" TEXT NOT NULL DEFAULT 'platform',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "channels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stream_sessions" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "twitchStreamId" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "durationSeconds" INTEGER,
    "title" TEXT,
    "category" TEXT,
    "avgViewers" INTEGER,
    "peakViewers" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stream_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stream_metrics" (
    "id" TEXT NOT NULL,
    "streamSessionId" TEXT NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "viewerCount" INTEGER NOT NULL DEFAULT 0,
    "chatCount" INTEGER DEFAULT 0,

    CONSTRAINT "stream_metrics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_daily_stats" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "streamSeconds" INTEGER NOT NULL DEFAULT 0,
    "streamCount" INTEGER NOT NULL DEFAULT 0,
    "avgViewers" INTEGER,
    "peakViewers" INTEGER,
    "subsTotal" INTEGER,
    "subsDelta" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "channel_daily_stats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "viewer_channel_daily_stats" (
    "id" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "watchSeconds" INTEGER NOT NULL DEFAULT 0,
    "messageCount" INTEGER NOT NULL DEFAULT 0,
    "emoteCount" INTEGER NOT NULL DEFAULT 0,
    "source" TEXT NOT NULL DEFAULT 'chat',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "viewer_channel_daily_stats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "viewer_channel_messages" (
    "id" TEXT NOT NULL,
    "messageDedupKey" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "messageText" TEXT NOT NULL,
    "messageType" TEXT NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL,
    "badges" TEXT,
    "emotesUsed" TEXT,
    "bitsAmount" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "viewer_channel_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "extension_heartbeat_dedups" (
    "id" TEXT NOT NULL,
    "dedupKey" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "heartbeatTimestamp" TIMESTAMP(3) NOT NULL,
    "durationSeconds" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "extension_heartbeat_dedups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "viewer_channel_message_daily_aggs" (
    "id" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "totalMessages" INTEGER NOT NULL DEFAULT 0,
    "chatMessages" INTEGER NOT NULL DEFAULT 0,
    "subscriptions" INTEGER NOT NULL DEFAULT 0,
    "cheers" INTEGER NOT NULL DEFAULT 0,
    "giftSubs" INTEGER NOT NULL DEFAULT 0,
    "raids" INTEGER NOT NULL DEFAULT 0,
    "totalBits" INTEGER DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "viewer_channel_message_daily_aggs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "twitch_tokens" (
    "id" TEXT NOT NULL,
    "ownerType" TEXT NOT NULL,
    "streamerId" TEXT,
    "viewerId" TEXT,
    "accessToken" TEXT NOT NULL,
    "refreshToken" TEXT,
    "expiresAt" TIMESTAMP(3),
    "scopes" TEXT NOT NULL DEFAULT '[]',
    "status" TEXT NOT NULL DEFAULT 'active',
    "lastValidatedAt" TIMESTAMP(3),
    "failureCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "twitch_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "system_settings" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "system_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "listener_instances" (
    "id" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "channelCount" INTEGER NOT NULL DEFAULT 0,
    "lastHeartbeat" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "listener_instances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "channel_listener_locks" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "instanceId" TEXT NOT NULL,
    "lastHeartbeat" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acquiredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "channel_listener_locks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_follows" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "userType" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "followedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_follows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "viewer_channel_lifetime_stats" (
    "id" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "totalWatchTimeMinutes" INTEGER NOT NULL DEFAULT 0,
    "totalSessions" INTEGER NOT NULL DEFAULT 0,
    "avgSessionMinutes" INTEGER NOT NULL DEFAULT 0,
    "firstWatchedAt" TIMESTAMP(3),
    "lastWatchedAt" TIMESTAMP(3),
    "totalMessages" INTEGER NOT NULL DEFAULT 0,
    "totalChatMessages" INTEGER NOT NULL DEFAULT 0,
    "totalSubscriptions" INTEGER NOT NULL DEFAULT 0,
    "totalCheers" INTEGER NOT NULL DEFAULT 0,
    "totalBits" INTEGER NOT NULL DEFAULT 0,
    "trackingStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "trackingDays" INTEGER NOT NULL DEFAULT 0,
    "longestStreakDays" INTEGER NOT NULL DEFAULT 0,
    "currentStreakDays" INTEGER NOT NULL DEFAULT 0,
    "activeDaysLast30" INTEGER NOT NULL DEFAULT 0,
    "activeDaysLast90" INTEGER NOT NULL DEFAULT 0,
    "mostActiveMonth" TEXT,
    "mostActiveMonthCount" INTEGER NOT NULL DEFAULT 0,
    "watchTimePercentile" DOUBLE PRECISION,
    "messagePercentile" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "viewer_channel_lifetime_stats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "viewer_channel_summary" (
    "viewerId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "channelName" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "avatarUrl" TEXT NOT NULL,
    "category" TEXT,
    "isLive" BOOLEAN NOT NULL,
    "viewerCount" INTEGER,
    "streamStartedAt" TIMESTAMP(3),
    "lastWatched" TIMESTAMP(3),
    "totalWatchMin" INTEGER NOT NULL DEFAULT 0,
    "messageCount" INTEGER NOT NULL DEFAULT 0,
    "isExternal" BOOLEAN NOT NULL DEFAULT false,
    "followedAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "viewer_channel_summary_pkey" PRIMARY KEY ("viewerId","channelId")
);

-- CreateTable
CREATE TABLE "channel_hourly_stats" (
    "channelId" TEXT NOT NULL,
    "dayOfWeek" INTEGER NOT NULL,
    "hour" INTEGER NOT NULL,
    "totalHours" DOUBLE PRECISION NOT NULL,
    "range" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "channel_hourly_stats_pkey" PRIMARY KEY ("channelId","dayOfWeek","hour","range")
);

-- CreateTable
CREATE TABLE "viewer_dashboard_layouts" (
    "id" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "layout" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "viewer_dashboard_layouts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "viewer_privacy_consents" (
    "id" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "consentVersion" TEXT NOT NULL DEFAULT 'v1.0',
    "consentGivenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "collectDailyWatchTime" BOOLEAN NOT NULL DEFAULT true,
    "collectWatchTimeDistribution" BOOLEAN NOT NULL DEFAULT true,
    "collectMonthlyAggregates" BOOLEAN NOT NULL DEFAULT true,
    "collectChatMessages" BOOLEAN NOT NULL DEFAULT true,
    "collectInteractions" BOOLEAN NOT NULL DEFAULT true,
    "collectInteractionFrequency" BOOLEAN NOT NULL DEFAULT true,
    "collectBadgeProgress" BOOLEAN NOT NULL DEFAULT true,
    "collectFootprintData" BOOLEAN NOT NULL DEFAULT true,
    "collectRankings" BOOLEAN NOT NULL DEFAULT true,
    "collectRadarAnalysis" BOOLEAN NOT NULL DEFAULT true,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "viewer_privacy_consents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deletion_requests" (
    "id" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "executionScheduledAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',

    CONSTRAINT "deletion_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "export_jobs" (
    "id" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "downloadPath" TEXT,
    "expiresAt" TIMESTAMP(3),
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "export_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "data_retention_logs" (
    "id" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "executedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "data_retention_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "privacy_audit_logs" (
    "id" TEXT NOT NULL,
    "viewerId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "details" TEXT NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "privacy_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "viewer_channel_videos" (
    "id" TEXT NOT NULL,
    "twitchVideoId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "thumbnailUrl" TEXT,
    "viewCount" INTEGER NOT NULL,
    "duration" TEXT NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "viewer_channel_videos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "viewer_channel_clips" (
    "id" TEXT NOT NULL,
    "twitchClipId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "creatorName" TEXT,
    "title" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "thumbnailUrl" TEXT,
    "viewCount" INTEGER NOT NULL,
    "duration" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "viewer_channel_clips_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "videos" (
    "id" TEXT NOT NULL,
    "twitchVideoId" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "url" TEXT NOT NULL,
    "thumbnailUrl" TEXT,
    "viewCount" INTEGER NOT NULL,
    "duration" TEXT NOT NULL,
    "language" TEXT,
    "type" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "publishedAt" TIMESTAMP(3) NOT NULL,
    "scrapedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "videos_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "clips" (
    "id" TEXT NOT NULL,
    "twitchClipId" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "creatorId" TEXT,
    "creatorName" TEXT,
    "videoId" TEXT,
    "gameId" TEXT,
    "title" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "embedUrl" TEXT,
    "thumbnailUrl" TEXT,
    "viewCount" INTEGER NOT NULL,
    "duration" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "scrapedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "clips_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "streamer_setting_templates" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "templateName" TEXT NOT NULL,
    "title" TEXT,
    "gameId" TEXT,
    "gameName" TEXT,
    "tags" TEXT,
    "language" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "streamer_setting_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_snapshots" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "snapshotDate" TIMESTAMP(3) NOT NULL,
    "tier1Count" INTEGER NOT NULL DEFAULT 0,
    "tier2Count" INTEGER NOT NULL DEFAULT 0,
    "tier3Count" INTEGER NOT NULL DEFAULT 0,
    "totalSubscribers" INTEGER NOT NULL DEFAULT 0,
    "estimatedRevenue" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cheer_events" (
    "id" TEXT NOT NULL,
    "streamerId" TEXT NOT NULL,
    "twitchUserId" TEXT,
    "userName" TEXT,
    "bits" INTEGER NOT NULL,
    "message" TEXT,
    "isAnonymous" BOOLEAN NOT NULL DEFAULT false,
    "cheeredAt" TIMESTAMP(3) NOT NULL,
    "cheeredDate" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cheer_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cheer_daily_agg" (
    "streamerId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "totalBits" INTEGER NOT NULL DEFAULT 0,
    "eventCount" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cheer_daily_agg_pkey" PRIMARY KEY ("streamerId","date")
);

-- CreateIndex
CREATE UNIQUE INDEX "streamers_twitchUserId_key" ON "streamers"("twitchUserId");

-- CreateIndex
CREATE UNIQUE INDEX "viewers_twitchUserId_key" ON "viewers"("twitchUserId");

-- CreateIndex
CREATE UNIQUE INDEX "channels_twitchChannelId_key" ON "channels"("twitchChannelId");

-- CreateIndex
CREATE INDEX "channels_isLive_idx" ON "channels"("isLive");

-- CreateIndex
CREATE INDEX "channels_lastLiveCheckAt_idx" ON "channels"("lastLiveCheckAt");

-- CreateIndex
CREATE INDEX "channels_channelName_idx" ON "channels"("channelName");

-- CreateIndex
CREATE INDEX "channels_isMonitored_id_idx" ON "channels"("isMonitored", "id");

-- CreateIndex
CREATE INDEX "channels_isMonitored_twitchChannelId_idx" ON "channels"("isMonitored", "twitchChannelId");

-- CreateIndex
CREATE INDEX "channels_isMonitored_isLive_idx" ON "channels"("isMonitored", "isLive");

-- CreateIndex
CREATE UNIQUE INDEX "stream_sessions_twitchStreamId_key" ON "stream_sessions"("twitchStreamId");

-- CreateIndex
CREATE INDEX "stream_sessions_channelId_startedAt_idx" ON "stream_sessions"("channelId", "startedAt");

-- CreateIndex
CREATE INDEX "stream_sessions_channelId_endedAt_idx" ON "stream_sessions"("channelId", "endedAt");

-- CreateIndex
CREATE INDEX "stream_sessions_endedAt_idx" ON "stream_sessions"("endedAt");

-- CreateIndex
CREATE INDEX "stream_metrics_streamSessionId_timestamp_idx" ON "stream_metrics"("streamSessionId", "timestamp");

-- CreateIndex
CREATE UNIQUE INDEX "channel_daily_stats_channelId_date_key" ON "channel_daily_stats"("channelId", "date");

-- CreateIndex
CREATE INDEX "viewer_channel_daily_stats_viewerId_idx" ON "viewer_channel_daily_stats"("viewerId");

-- CreateIndex
CREATE INDEX "viewer_channel_daily_stats_updatedAt_viewerId_channelId_idx" ON "viewer_channel_daily_stats"("updatedAt", "viewerId", "channelId");

-- CreateIndex
CREATE UNIQUE INDEX "viewer_channel_daily_stats_viewerId_channelId_date_key" ON "viewer_channel_daily_stats"("viewerId", "channelId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "viewer_channel_messages_messageDedupKey_key" ON "viewer_channel_messages"("messageDedupKey");

-- CreateIndex
CREATE INDEX "viewer_channel_messages_viewerId_channelId_timestamp_idx" ON "viewer_channel_messages"("viewerId", "channelId", "timestamp");

-- CreateIndex
CREATE INDEX "viewer_channel_messages_timestamp_idx" ON "viewer_channel_messages"("timestamp");

-- CreateIndex
CREATE INDEX "viewer_channel_messages_channelId_timestamp_idx" ON "viewer_channel_messages"("channelId", "timestamp");

-- CreateIndex
CREATE UNIQUE INDEX "extension_heartbeat_dedups_dedupKey_key" ON "extension_heartbeat_dedups"("dedupKey");

-- CreateIndex
CREATE INDEX "extension_heartbeat_dedups_viewerId_channelId_heartbeatTime_idx" ON "extension_heartbeat_dedups"("viewerId", "channelId", "heartbeatTimestamp");

-- CreateIndex
CREATE INDEX "extension_heartbeat_dedups_createdAt_idx" ON "extension_heartbeat_dedups"("createdAt");

-- CreateIndex
CREATE INDEX "viewer_channel_message_daily_aggs_viewerId_idx" ON "viewer_channel_message_daily_aggs"("viewerId");

-- CreateIndex
CREATE INDEX "viewer_channel_message_daily_aggs_channelId_idx" ON "viewer_channel_message_daily_aggs"("channelId");

-- CreateIndex
CREATE INDEX "viewer_channel_message_daily_aggs_updatedAt_viewerId_channe_idx" ON "viewer_channel_message_daily_aggs"("updatedAt", "viewerId", "channelId");

-- CreateIndex
CREATE UNIQUE INDEX "viewer_channel_message_daily_aggs_viewerId_channelId_date_key" ON "viewer_channel_message_daily_aggs"("viewerId", "channelId", "date");

-- CreateIndex
CREATE INDEX "twitch_tokens_ownerType_idx" ON "twitch_tokens"("ownerType");

-- CreateIndex
CREATE INDEX "twitch_tokens_status_idx" ON "twitch_tokens"("status");

-- CreateIndex
CREATE INDEX "twitch_tokens_streamerId_idx" ON "twitch_tokens"("streamerId");

-- CreateIndex
CREATE INDEX "twitch_tokens_viewerId_idx" ON "twitch_tokens"("viewerId");

-- CreateIndex
CREATE INDEX "twitch_tokens_ownerType_status_idx" ON "twitch_tokens"("ownerType", "status");

-- CreateIndex
CREATE INDEX "twitch_tokens_expiresAt_idx" ON "twitch_tokens"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "system_settings_key_key" ON "system_settings"("key");

-- CreateIndex
CREATE UNIQUE INDEX "listener_instances_instanceId_key" ON "listener_instances"("instanceId");

-- CreateIndex
CREATE INDEX "listener_instances_lastHeartbeat_idx" ON "listener_instances"("lastHeartbeat");

-- CreateIndex
CREATE UNIQUE INDEX "channel_listener_locks_channelId_key" ON "channel_listener_locks"("channelId");

-- CreateIndex
CREATE INDEX "channel_listener_locks_instanceId_idx" ON "channel_listener_locks"("instanceId");

-- CreateIndex
CREATE INDEX "channel_listener_locks_lastHeartbeat_idx" ON "channel_listener_locks"("lastHeartbeat");

-- CreateIndex
CREATE INDEX "user_follows_userId_idx" ON "user_follows"("userId");

-- CreateIndex
CREATE INDEX "user_follows_channelId_idx" ON "user_follows"("channelId");

-- CreateIndex
CREATE INDEX "user_follows_userId_userType_idx" ON "user_follows"("userId", "userType");

-- CreateIndex
CREATE UNIQUE INDEX "user_follows_userId_channelId_key" ON "user_follows"("userId", "channelId");

-- CreateIndex
CREATE INDEX "viewer_channel_lifetime_stats_viewerId_idx" ON "viewer_channel_lifetime_stats"("viewerId");

-- CreateIndex
CREATE INDEX "viewer_channel_lifetime_stats_channelId_idx" ON "viewer_channel_lifetime_stats"("channelId");

-- CreateIndex
CREATE INDEX "viewer_channel_lifetime_stats_viewerId_lastWatchedAt_idx" ON "viewer_channel_lifetime_stats"("viewerId", "lastWatchedAt");

-- CreateIndex
CREATE UNIQUE INDEX "viewer_channel_lifetime_stats_viewerId_channelId_key" ON "viewer_channel_lifetime_stats"("viewerId", "channelId");

-- CreateIndex
CREATE INDEX "viewer_channel_summary_viewerId_isLive_idx" ON "viewer_channel_summary"("viewerId", "isLive");

-- CreateIndex
CREATE INDEX "viewer_channel_summary_channelId_idx" ON "viewer_channel_summary"("channelId");

-- CreateIndex
CREATE INDEX "channel_hourly_stats_channelId_range_idx" ON "channel_hourly_stats"("channelId", "range");

-- CreateIndex
CREATE INDEX "viewer_dashboard_layouts_viewerId_idx" ON "viewer_dashboard_layouts"("viewerId");

-- CreateIndex
CREATE UNIQUE INDEX "viewer_dashboard_layouts_viewerId_channelId_key" ON "viewer_dashboard_layouts"("viewerId", "channelId");

-- CreateIndex
CREATE UNIQUE INDEX "viewer_privacy_consents_viewerId_key" ON "viewer_privacy_consents"("viewerId");

-- CreateIndex
CREATE UNIQUE INDEX "deletion_requests_viewerId_key" ON "deletion_requests"("viewerId");

-- CreateIndex
CREATE INDEX "deletion_requests_executionScheduledAt_status_idx" ON "deletion_requests"("executionScheduledAt", "status");

-- CreateIndex
CREATE INDEX "export_jobs_viewerId_idx" ON "export_jobs"("viewerId");

-- CreateIndex
CREATE INDEX "export_jobs_expiresAt_idx" ON "export_jobs"("expiresAt");

-- CreateIndex
CREATE INDEX "data_retention_logs_viewerId_idx" ON "data_retention_logs"("viewerId");

-- CreateIndex
CREATE INDEX "data_retention_logs_executedAt_idx" ON "data_retention_logs"("executedAt");

-- CreateIndex
CREATE INDEX "privacy_audit_logs_viewerId_idx" ON "privacy_audit_logs"("viewerId");

-- CreateIndex
CREATE INDEX "privacy_audit_logs_timestamp_idx" ON "privacy_audit_logs"("timestamp");

-- CreateIndex
CREATE UNIQUE INDEX "viewer_channel_videos_twitchVideoId_key" ON "viewer_channel_videos"("twitchVideoId");

-- CreateIndex
CREATE INDEX "viewer_channel_videos_channelId_idx" ON "viewer_channel_videos"("channelId");

-- CreateIndex
CREATE INDEX "viewer_channel_videos_publishedAt_idx" ON "viewer_channel_videos"("publishedAt");

-- CreateIndex
CREATE UNIQUE INDEX "viewer_channel_clips_twitchClipId_key" ON "viewer_channel_clips"("twitchClipId");

-- CreateIndex
CREATE INDEX "viewer_channel_clips_channelId_idx" ON "viewer_channel_clips"("channelId");

-- CreateIndex
CREATE INDEX "viewer_channel_clips_viewCount_idx" ON "viewer_channel_clips"("viewCount" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "videos_twitchVideoId_key" ON "videos"("twitchVideoId");

-- CreateIndex
CREATE INDEX "videos_streamerId_idx" ON "videos"("streamerId");

-- CreateIndex
CREATE INDEX "videos_createdAt_idx" ON "videos"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "clips_twitchClipId_key" ON "clips"("twitchClipId");

-- CreateIndex
CREATE INDEX "clips_streamerId_idx" ON "clips"("streamerId");

-- CreateIndex
CREATE INDEX "clips_createdAt_idx" ON "clips"("createdAt");

-- CreateIndex
CREATE INDEX "clips_viewCount_idx" ON "clips"("viewCount");

-- CreateIndex
CREATE INDEX "streamer_setting_templates_streamerId_idx" ON "streamer_setting_templates"("streamerId");

-- CreateIndex
CREATE INDEX "subscription_snapshots_streamerId_idx" ON "subscription_snapshots"("streamerId");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_snapshots_streamerId_snapshotDate_key" ON "subscription_snapshots"("streamerId", "snapshotDate");

-- CreateIndex
CREATE INDEX "cheer_events_streamerId_cheeredAt_idx" ON "cheer_events"("streamerId", "cheeredAt");

-- CreateIndex
CREATE INDEX "cheer_events_streamerId_cheeredDate_idx" ON "cheer_events"("streamerId", "cheeredDate");

-- CreateIndex
CREATE INDEX "cheer_events_streamerId_userName_isAnonymous_idx" ON "cheer_events"("streamerId", "userName", "isAnonymous");

-- CreateIndex
CREATE INDEX "cheer_daily_agg_streamerId_idx" ON "cheer_daily_agg"("streamerId");

-- AddForeignKey
ALTER TABLE "channels" ADD CONSTRAINT "channels_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "streamers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stream_sessions" ADD CONSTRAINT "stream_sessions_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stream_metrics" ADD CONSTRAINT "stream_metrics_streamSessionId_fkey" FOREIGN KEY ("streamSessionId") REFERENCES "stream_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_daily_stats" ADD CONSTRAINT "channel_daily_stats_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_daily_stats" ADD CONSTRAINT "viewer_channel_daily_stats_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_daily_stats" ADD CONSTRAINT "viewer_channel_daily_stats_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_messages" ADD CONSTRAINT "viewer_channel_messages_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_messages" ADD CONSTRAINT "viewer_channel_messages_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extension_heartbeat_dedups" ADD CONSTRAINT "extension_heartbeat_dedups_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "extension_heartbeat_dedups" ADD CONSTRAINT "extension_heartbeat_dedups_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_message_daily_aggs" ADD CONSTRAINT "viewer_channel_message_daily_aggs_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_message_daily_aggs" ADD CONSTRAINT "viewer_channel_message_daily_aggs_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "twitch_tokens" ADD CONSTRAINT "twitch_tokens_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "twitch_tokens" ADD CONSTRAINT "twitch_tokens_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "streamers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_follows" ADD CONSTRAINT "user_follows_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_lifetime_stats" ADD CONSTRAINT "viewer_channel_lifetime_stats_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_lifetime_stats" ADD CONSTRAINT "viewer_channel_lifetime_stats_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_summary" ADD CONSTRAINT "viewer_channel_summary_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_summary" ADD CONSTRAINT "viewer_channel_summary_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "channel_hourly_stats" ADD CONSTRAINT "channel_hourly_stats_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_dashboard_layouts" ADD CONSTRAINT "viewer_dashboard_layouts_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_dashboard_layouts" ADD CONSTRAINT "viewer_dashboard_layouts_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_privacy_consents" ADD CONSTRAINT "viewer_privacy_consents_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "deletion_requests" ADD CONSTRAINT "deletion_requests_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "export_jobs" ADD CONSTRAINT "export_jobs_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "viewers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_videos" ADD CONSTRAINT "viewer_channel_videos_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "viewer_channel_clips" ADD CONSTRAINT "viewer_channel_clips_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "videos" ADD CONSTRAINT "videos_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "streamers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "clips" ADD CONSTRAINT "clips_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "streamers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "streamer_setting_templates" ADD CONSTRAINT "streamer_setting_templates_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "streamers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_snapshots" ADD CONSTRAINT "subscription_snapshots_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "streamers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cheer_events" ADD CONSTRAINT "cheer_events_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "streamers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cheer_daily_agg" ADD CONSTRAINT "cheer_daily_agg_streamerId_fkey" FOREIGN KEY ("streamerId") REFERENCES "streamers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
