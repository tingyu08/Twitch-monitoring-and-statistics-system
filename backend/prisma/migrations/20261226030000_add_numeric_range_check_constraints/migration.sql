-- 第 6 輪審查 AAD（TYP-5 殘餘）：數值欄位加 DB CHECK 範圍約束。
--
-- 盤點 schema 全部 65 個 Int/Float 欄位，本支為 61 欄、20 張表加
-- 每欄一個約束（<table>_<column>_check）。範圍的單一來源是
-- backend/src/types/db-values.ts 的 NUMERIC_RANGE_CHECKS；本檔與
-- 常數的一致性由 db-values.test.ts 重放全部 migration 解析最終
-- 約束定義鎖定（並解析 schema 全部數值欄位，要求每欄都在清單
-- 或附理由的排除清單），實際生效與邊界語意由
-- db-check-constraints.pg.test.ts 查 pg_constraint 並代入邊界值
-- 求值驗證。Prisma schema 不建模 CHECK，migrate diff 查不出約束
-- 缺失，套用後必須照 migrations/README.md 的查詢確認連同 ZU 的
-- 9 個共 70 個約束都存在。
--
-- 設計（與 Claude 兩輪辯論共識，沿用 ZU 的 guarded add）：
-- - 每張表一個獨立交易（stream_sessions 兩個，見下），同表多欄
--   以一條 ALTER TABLE 多個 ADD CONSTRAINT 一次掃描建立，不留
--   NOT VALID；lock_timeout 5 秒、statement_timeout 8 秒封頂。
--   既有資料有非法值時整條 ALTER 失敗被捕捉、只留 WARNING，
--   WARNING 以 GET STACKED DIAGNOSTICS 指出第一個違規約束名，
--   該表數值約束全未建立（完整違規清單以 README 盤點查詢為準），
--   其餘表照常；不自動 UPDATE 清理。
-- - 大表（messages、daily_stats、message_aggs、stream_metrics）
--   放最前面，逾時早失敗少留半套。
-- - 上限只加定義性邊界：dayOfWeek 0-6、hour 0-23、百分位
--   0-100、心跳 durationSeconds 1-3600（與 extension.schema、
--   heartbeat-ingest 的驗證及 dedup 重疊查詢下界共用常數
--   MAX_HEARTBEAT_DURATION_SECONDS；日後放寬須先套 migration
--   放寬本約束，否則心跳 flush 會被擋）。activeDaysLast30/90
--   不加上限：窗口定義曾改（31/91 改 30/90），且 SQL 只有下界、
--   心跳容許超前 60 秒可能寫出明天的列，現行程式就可能算出
--   31。streamSeconds/watchSeconds 不加 86400 上限（重疊場次
--   求和、訊息估算可能超過；watchSeconds 只記錄非負現況，不
--   代表 UL 觀看時數語意已決策）。
-- - Float 欄位（totalHours、clip duration、estimatedRevenue）
--   用 >= 0 AND < 'Infinity'::float8：PostgreSQL 視 NaN 大於
--   所有值，單寫 >= 0 會放行 NaN；此寫法一併擋 NaN 與正負
--   Infinity。百分位有上限 100，NaN/Infinity 自然不通過。
-- - 排除 4 欄（理由見 db-values.ts NUMERIC_RANGE_EXCLUSIONS）：
--   viewers.tokenVersion/consentVersion 與
--   refresh_token_families.generation 是版本號，程式只比相等
--   或代差、負值本身不代表錯誤，且位在 auth 路徑；
--   channel_daily_stats.subsDelta 是 LAG 差值，合法負值。
-- - 外部來源欄位（currentViewerCount、viewCount、clip
--   duration、bits）仍加非負：與 videos.type 不同，值集合會
--   合法擴充、負計數永遠不合法。currentViewerCount 的來源
--   已在 twitch-helix 映射處夾成非負，避免單一頻道的異常值
--   讓整批開關台更新失敗。
-- - stream_sessions.durationSeconds 獨立交易：舊 EventSub
--   offline 路徑未夾值（endedAt 可早於 startedAt），歷史資料
--   可能有負時長，獨立出來避免連累 avg/peakViewers。注意
--   套用時機：若正式環境仍是未夾值的舊版 EventSub 寫法，約束
--   上線後時鐘偏差造成的負時長會讓該交易失敗（之後排程應會
--   補關場次）；新版 stream-session.service 已保證非負。負的
--   歷史值清理 SQL 見 migrations/README.md。
-- - 日後若用負增量做 upsert（ON CONFLICT 會先檢查提議插入的
--   列），即使相加後為正也會被本約束擋下，須先評估。
--
-- 套用時機：排在既有待套 migration 之後（依時間戳，ZU 的
-- 20261226020000 之後），先套用再部署新碼（順序同
-- migrations/README.md「部署限制」）；挑離峰套用，20 張表撞
-- 等鎖逾時的機會比 ZU 高，失敗重跑會從第一張表開始、區塊
-- 冪等。失敗復原（25P02、resolve --rolled-back、缺約束時
-- 清理後以 psql 補跑區塊）見 README。


BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_messages"
  DROP CONSTRAINT IF EXISTS "viewer_channel_messages_bitsAmount_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "viewer_channel_messages"
    ADD CONSTRAINT "viewer_channel_messages_bitsAmount_check"
      CHECK ("bitsAmount" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_daily_stats"
  DROP CONSTRAINT IF EXISTS "viewer_channel_daily_stats_watchSeconds_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_daily_stats_messageCount_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_daily_stats_emoteCount_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "viewer_channel_daily_stats"
    ADD CONSTRAINT "viewer_channel_daily_stats_watchSeconds_check"
      CHECK ("watchSeconds" >= 0),
    ADD CONSTRAINT "viewer_channel_daily_stats_messageCount_check"
      CHECK ("messageCount" >= 0),
    ADD CONSTRAINT "viewer_channel_daily_stats_emoteCount_check"
      CHECK ("emoteCount" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_message_daily_aggs"
  DROP CONSTRAINT IF EXISTS "viewer_channel_message_daily_aggs_totalMessages_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_message_daily_aggs_chatMessages_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_message_daily_aggs_subscriptions_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_message_daily_aggs_cheers_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_message_daily_aggs_giftSubs_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_message_daily_aggs_raids_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_message_daily_aggs_totalBits_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "viewer_channel_message_daily_aggs"
    ADD CONSTRAINT "viewer_channel_message_daily_aggs_totalMessages_check"
      CHECK ("totalMessages" >= 0),
    ADD CONSTRAINT "viewer_channel_message_daily_aggs_chatMessages_check"
      CHECK ("chatMessages" >= 0),
    ADD CONSTRAINT "viewer_channel_message_daily_aggs_subscriptions_check"
      CHECK ("subscriptions" >= 0),
    ADD CONSTRAINT "viewer_channel_message_daily_aggs_cheers_check"
      CHECK ("cheers" >= 0),
    ADD CONSTRAINT "viewer_channel_message_daily_aggs_giftSubs_check"
      CHECK ("giftSubs" >= 0),
    ADD CONSTRAINT "viewer_channel_message_daily_aggs_raids_check"
      CHECK ("raids" >= 0),
    ADD CONSTRAINT "viewer_channel_message_daily_aggs_totalBits_check"
      CHECK ("totalBits" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "stream_metrics"
  DROP CONSTRAINT IF EXISTS "stream_metrics_viewerCount_check",
  DROP CONSTRAINT IF EXISTS "stream_metrics_chatCount_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "stream_metrics"
    ADD CONSTRAINT "stream_metrics_viewerCount_check"
      CHECK ("viewerCount" >= 0),
    ADD CONSTRAINT "stream_metrics_chatCount_check"
      CHECK ("chatCount" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "stream_sessions"
  DROP CONSTRAINT IF EXISTS "stream_sessions_avgViewers_check",
  DROP CONSTRAINT IF EXISTS "stream_sessions_peakViewers_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "stream_sessions"
    ADD CONSTRAINT "stream_sessions_avgViewers_check"
      CHECK ("avgViewers" >= 0),
    ADD CONSTRAINT "stream_sessions_peakViewers_check"
      CHECK ("peakViewers" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "stream_sessions"
  DROP CONSTRAINT IF EXISTS "stream_sessions_durationSeconds_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "stream_sessions"
    ADD CONSTRAINT "stream_sessions_durationSeconds_check"
      CHECK ("durationSeconds" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "channel_daily_stats"
  DROP CONSTRAINT IF EXISTS "channel_daily_stats_streamSeconds_check",
  DROP CONSTRAINT IF EXISTS "channel_daily_stats_streamCount_check",
  DROP CONSTRAINT IF EXISTS "channel_daily_stats_avgViewers_check",
  DROP CONSTRAINT IF EXISTS "channel_daily_stats_peakViewers_check",
  DROP CONSTRAINT IF EXISTS "channel_daily_stats_subsTotal_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "channel_daily_stats"
    ADD CONSTRAINT "channel_daily_stats_streamSeconds_check"
      CHECK ("streamSeconds" >= 0),
    ADD CONSTRAINT "channel_daily_stats_streamCount_check"
      CHECK ("streamCount" >= 0),
    ADD CONSTRAINT "channel_daily_stats_avgViewers_check"
      CHECK ("avgViewers" >= 0),
    ADD CONSTRAINT "channel_daily_stats_peakViewers_check"
      CHECK ("peakViewers" >= 0),
    ADD CONSTRAINT "channel_daily_stats_subsTotal_check"
      CHECK ("subsTotal" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_lifetime_stats"
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_totalWatchTimeMinutes_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_totalSessions_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_avgSessionMinutes_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_totalMessages_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_totalChatMessages_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_totalSubscriptions_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_totalCheers_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_totalBits_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_trackingDays_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_longestStreakDays_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_currentStreakDays_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_activeDaysLast30_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_activeDaysLast90_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_mostActiveMonthCount_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_watchTimePercentile_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_lifetime_stats_messagePercentile_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "viewer_channel_lifetime_stats"
    ADD CONSTRAINT "viewer_channel_lifetime_stats_totalWatchTimeMinutes_check"
      CHECK ("totalWatchTimeMinutes" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_totalSessions_check"
      CHECK ("totalSessions" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_avgSessionMinutes_check"
      CHECK ("avgSessionMinutes" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_totalMessages_check"
      CHECK ("totalMessages" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_totalChatMessages_check"
      CHECK ("totalChatMessages" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_totalSubscriptions_check"
      CHECK ("totalSubscriptions" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_totalCheers_check"
      CHECK ("totalCheers" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_totalBits_check"
      CHECK ("totalBits" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_trackingDays_check"
      CHECK ("trackingDays" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_longestStreakDays_check"
      CHECK ("longestStreakDays" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_currentStreakDays_check"
      CHECK ("currentStreakDays" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_activeDaysLast30_check"
      CHECK ("activeDaysLast30" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_activeDaysLast90_check"
      CHECK ("activeDaysLast90" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_mostActiveMonthCount_check"
      CHECK ("mostActiveMonthCount" >= 0),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_watchTimePercentile_check"
      CHECK ("watchTimePercentile" >= 0 AND "watchTimePercentile" <= 100),
    ADD CONSTRAINT "viewer_channel_lifetime_stats_messagePercentile_check"
      CHECK ("messagePercentile" >= 0 AND "messagePercentile" <= 100);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "channels"
  DROP CONSTRAINT IF EXISTS "channels_currentViewerCount_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "channels"
    ADD CONSTRAINT "channels_currentViewerCount_check"
      CHECK ("currentViewerCount" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_summary"
  DROP CONSTRAINT IF EXISTS "viewer_channel_summary_viewerCount_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_summary_totalWatchMin_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_summary_messageCount_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "viewer_channel_summary"
    ADD CONSTRAINT "viewer_channel_summary_viewerCount_check"
      CHECK ("viewerCount" >= 0),
    ADD CONSTRAINT "viewer_channel_summary_totalWatchMin_check"
      CHECK ("totalWatchMin" >= 0),
    ADD CONSTRAINT "viewer_channel_summary_messageCount_check"
      CHECK ("messageCount" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "channel_hourly_stats"
  DROP CONSTRAINT IF EXISTS "channel_hourly_stats_dayOfWeek_check",
  DROP CONSTRAINT IF EXISTS "channel_hourly_stats_hour_check",
  DROP CONSTRAINT IF EXISTS "channel_hourly_stats_totalHours_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "channel_hourly_stats"
    ADD CONSTRAINT "channel_hourly_stats_dayOfWeek_check"
      CHECK ("dayOfWeek" >= 0 AND "dayOfWeek" <= 6),
    ADD CONSTRAINT "channel_hourly_stats_hour_check"
      CHECK ("hour" >= 0 AND "hour" <= 23),
    ADD CONSTRAINT "channel_hourly_stats_totalHours_check"
      CHECK ("totalHours" >= 0 AND "totalHours" < 'Infinity'::float8);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "extension_heartbeat_dedups"
  DROP CONSTRAINT IF EXISTS "extension_heartbeat_dedups_durationSeconds_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "extension_heartbeat_dedups"
    ADD CONSTRAINT "extension_heartbeat_dedups_durationSeconds_check"
      CHECK ("durationSeconds" >= 1 AND "durationSeconds" <= 3600);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "twitch_tokens"
  DROP CONSTRAINT IF EXISTS "twitch_tokens_failureCount_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "twitch_tokens"
    ADD CONSTRAINT "twitch_tokens_failureCount_check"
      CHECK ("failureCount" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "listener_instances"
  DROP CONSTRAINT IF EXISTS "listener_instances_channelCount_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "listener_instances"
    ADD CONSTRAINT "listener_instances_channelCount_check"
      CHECK ("channelCount" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "videos"
  DROP CONSTRAINT IF EXISTS "videos_viewCount_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "videos"
    ADD CONSTRAINT "videos_viewCount_check"
      CHECK ("viewCount" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "clips"
  DROP CONSTRAINT IF EXISTS "clips_viewCount_check",
  DROP CONSTRAINT IF EXISTS "clips_duration_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "clips"
    ADD CONSTRAINT "clips_viewCount_check"
      CHECK ("viewCount" >= 0),
    ADD CONSTRAINT "clips_duration_check"
      CHECK ("duration" >= 0 AND "duration" < 'Infinity'::float8);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_videos"
  DROP CONSTRAINT IF EXISTS "viewer_channel_videos_viewCount_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "viewer_channel_videos"
    ADD CONSTRAINT "viewer_channel_videos_viewCount_check"
      CHECK ("viewCount" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_clips"
  DROP CONSTRAINT IF EXISTS "viewer_channel_clips_viewCount_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_clips_duration_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "viewer_channel_clips"
    ADD CONSTRAINT "viewer_channel_clips_viewCount_check"
      CHECK ("viewCount" >= 0),
    ADD CONSTRAINT "viewer_channel_clips_duration_check"
      CHECK ("duration" >= 0 AND "duration" < 'Infinity'::float8);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "subscription_snapshots"
  DROP CONSTRAINT IF EXISTS "subscription_snapshots_tier1Count_check",
  DROP CONSTRAINT IF EXISTS "subscription_snapshots_tier2Count_check",
  DROP CONSTRAINT IF EXISTS "subscription_snapshots_tier3Count_check",
  DROP CONSTRAINT IF EXISTS "subscription_snapshots_totalSubscribers_check",
  DROP CONSTRAINT IF EXISTS "subscription_snapshots_estimatedRevenue_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "subscription_snapshots"
    ADD CONSTRAINT "subscription_snapshots_tier1Count_check"
      CHECK ("tier1Count" >= 0),
    ADD CONSTRAINT "subscription_snapshots_tier2Count_check"
      CHECK ("tier2Count" >= 0),
    ADD CONSTRAINT "subscription_snapshots_tier3Count_check"
      CHECK ("tier3Count" >= 0),
    ADD CONSTRAINT "subscription_snapshots_totalSubscribers_check"
      CHECK ("totalSubscribers" >= 0),
    ADD CONSTRAINT "subscription_snapshots_estimatedRevenue_check"
      CHECK ("estimatedRevenue" >= 0 AND "estimatedRevenue" < 'Infinity'::float8);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "cheer_events"
  DROP CONSTRAINT IF EXISTS "cheer_events_bits_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "cheer_events"
    ADD CONSTRAINT "cheer_events_bits_check"
      CHECK ("bits" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "cheer_daily_agg"
  DROP CONSTRAINT IF EXISTS "cheer_daily_agg_totalBits_check",
  DROP CONSTRAINT IF EXISTS "cheer_daily_agg_eventCount_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "cheer_daily_agg"
    ADD CONSTRAINT "cheer_daily_agg_totalBits_check"
      CHECK ("totalBits" >= 0),
    ADD CONSTRAINT "cheer_daily_agg_eventCount_check"
      CHECK ("eventCount" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING 'AAD: % 有非法既有值，本表數值範圍約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;
