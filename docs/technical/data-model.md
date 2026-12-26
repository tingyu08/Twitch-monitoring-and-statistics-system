# 資料模型圖（Data Model）

> 現況文件（2026-12-26 建立，第 6 輪審查 ADR，rescore-2 #98）。
> 依 `backend/prisma/schema.prisma` 產生；schema 變更時同步更新本檔。
> 圖只畫 Prisma `@relation` 關聯（不畫欄位；`viewerId` 為 `@unique` 者畫一對一），欄位與索引以 schema 為準；
> CHECK 約束不在 Prisma 建模，見 `backend/prisma/migrations/README.md`。

共 35 個 model（含 AEQ #57 phase 1 已停寫並標 `@@ignore` 的
`ChannelDailyStat`；歷史列暫留供匯出 raw 讀取，phase 2 才刪表，
屆時 model 數與本圖同步扣減。`Streamer.email`、
`StreamMetric.chatCount`、`ViewerChannelMessage.messageText/badges/emotesUsed`、
`CheerEvent.message` 同為 phase 1 `@ignore` 停寫、phase 2 刪欄）。
觀看時數三份儲存（daily / lifetime / summary）
的單一來源方案尚未拍板，見 [`../adr/0002-watch-time-single-source-pending.md`](../adr/0002-watch-time-single-source-pending.md)。

```mermaid
erDiagram
    Viewer ||--o{ ViewerMessageClearMarker : ""
    Viewer ||--o{ RefreshTokenFamily : ""
    Streamer |o--o{ Channel : ""
    Channel ||--o{ StreamSession : ""
    StreamSession ||--o{ StreamMetric : ""
    Channel ||--o{ ChannelDailyStat : ""
    Channel ||--o{ ViewerChannelDailyStat : ""
    Viewer ||--o{ ViewerChannelDailyStat : ""
    Channel ||--o{ WatchTimeRecalcQueue : ""
    Viewer ||--o{ WatchTimeRecalcQueue : ""
    Viewer ||--o{ ViewerChannelMessage : ""
    Channel ||--o{ ViewerChannelMessage : ""
    Viewer ||--o{ ExtensionHeartbeatDedup : ""
    Channel ||--o{ ExtensionHeartbeatDedup : ""
    Viewer ||--o{ ViewerChannelMessageDailyAgg : ""
    Channel ||--o{ ViewerChannelMessageDailyAgg : ""
    Viewer |o--o{ TwitchToken : ""
    Streamer |o--o{ TwitchToken : ""
    Channel ||--o{ UserFollow : ""
    Viewer ||--o{ ViewerChannelLifetimeStats : ""
    Channel ||--o{ ViewerChannelLifetimeStats : ""
    Viewer ||--o{ ViewerChannelSummary : ""
    Channel ||--o{ ViewerChannelSummary : ""
    Channel ||--o{ ChannelHourlyStat : ""
    Viewer ||--o{ ViewerDashboardLayout : ""
    Channel ||--o{ ViewerDashboardLayout : ""
    Viewer ||--o| ViewerPrivacyConsent : ""
    Viewer ||--o| DeletionRequest : ""
    Viewer ||--o{ ExportJob : ""
    Channel ||--o{ ViewerChannelVideo : ""
    Channel ||--o{ ViewerChannelClip : ""
    Streamer ||--o{ Video : ""
    Streamer ||--o{ Clip : ""
    Streamer ||--o{ StreamerSettingTemplate : ""
    Streamer ||--o{ SubscriptionSnapshot : ""
    Streamer ||--o{ CheerEvent : ""
    Streamer ||--o{ CheerDailyAgg : ""
    SystemSetting {}
    ListenerInstance {}
    ChannelListenerLock {}
    DataRetentionLog {}
    PrivacyAuditLog {}
```

## Model 與資料表對照

| Model | 資料表（`@@map`） |
| ----- | ----------------- |
| Streamer | `streamers` |
| Viewer | `viewers` |
| ViewerMessageClearMarker | `viewer_message_clear_markers` |
| RefreshTokenFamily | `refresh_token_families` |
| Channel | `channels` |
| StreamSession | `stream_sessions` |
| StreamMetric | `stream_metrics` |
| ChannelDailyStat | `channel_daily_stats`（AEQ phase 1 `@@ignore`/停寫，phase 2 刪表） |
| ViewerChannelDailyStat | `viewer_channel_daily_stats` |
| WatchTimeRecalcQueue | `watch_time_recalc_queue` |
| ViewerChannelMessage | `viewer_channel_messages` |
| ExtensionHeartbeatDedup | `extension_heartbeat_dedups` |
| ViewerChannelMessageDailyAgg | `viewer_channel_message_daily_aggs` |
| TwitchToken | `twitch_tokens` |
| SystemSetting | `system_settings` |
| ListenerInstance | `listener_instances` |
| ChannelListenerLock | `channel_listener_locks` |
| UserFollow | `user_follows` |
| ViewerChannelLifetimeStats | `viewer_channel_lifetime_stats` |
| ViewerChannelSummary | `viewer_channel_summary` |
| ChannelHourlyStat | `channel_hourly_stats` |
| ViewerDashboardLayout | `viewer_dashboard_layouts` |
| ViewerPrivacyConsent | `viewer_privacy_consents` |
| DeletionRequest | `deletion_requests` |
| ExportJob | `export_jobs` |
| DataRetentionLog | `data_retention_logs` |
| PrivacyAuditLog | `privacy_audit_logs` |
| ViewerChannelVideo | `viewer_channel_videos` |
| ViewerChannelClip | `viewer_channel_clips` |
| Video | `videos` |
| Clip | `clips` |
| StreamerSettingTemplate | `streamer_setting_templates` |
| SubscriptionSnapshot | `subscription_snapshots` |
| CheerEvent | `cheer_events` |
| CheerDailyAgg | `cheer_daily_agg` |
