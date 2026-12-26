-- 死欄位/死表/日期型別 phase 2。
-- 前置：phase 1（停讀寫 + @ignore + messageText DEFAULT）已上線穩定。
-- 套用順序與盤點見 prisma/migrations/README.md「死欄位 phase 2」節：
-- 先備份、先跑唯讀盤點（死欄非空=0、日期全為 UTC 午夜、cheer 日
-- 聚合日期全為 YYYY-MM-DD）、離峰、先套本支再部署新碼。
-- 本支不可逆：刪欄/刪表後 rollback 只換映像救不了 schema，且
-- phase 1 版的匯出/刪帳 raw 路徑在刪表後會失效，不可 rollback
-- 回 phase 1 以前；復原靠套用前備份。
-- guarded/可重跑：欄/表/約束不存在時跳過，型別已是 date 時跳過
-- 轉型。壞資料不靜默處理：死欄有非空值、日期有非午夜列、
-- cheer 日聚合日期有壞格式時 RAISE 中止整支，人工決定後重跑。
-- 日期轉換一律 col::date（不可 AT TIME ZONE，負時區 session
-- 會少一天）。guard 以 current_schema() 判斷（pg 測試在獨立
-- schema 重放 migration，寫死 public 會整支靜默跳過）。
-- 等鎖上限 5 秒避免排隊擋住線上寫入；轉型整表重寫給 10 分鐘。
SET lock_timeout = '5s';
SET statement_timeout = '10min';

-- 1. 盤點守衛：死欄非空/非預設、非午夜日期、壞格式日期。
DO $$
DECLARE
  bad bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'streamers'
               AND column_name = 'email') THEN
    EXECUTE 'SELECT count(*) FROM streamers WHERE email IS NOT NULL' INTO bad;
    IF bad > 0 THEN
      RAISE EXCEPTION 'streamers.email still has % non-null rows; investigate before dropping', bad;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'stream_metrics'
               AND column_name = 'chatCount') THEN
    EXECUTE 'SELECT count(*) FROM stream_metrics WHERE "chatCount" IS NOT NULL AND "chatCount" <> 0' INTO bad;
    IF bad > 0 THEN
      RAISE EXCEPTION 'stream_metrics.chatCount still has % non-default rows; investigate before dropping', bad;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'viewer_channel_messages'
               AND column_name = 'messageText') THEN
    EXECUTE 'SELECT count(*) FROM viewer_channel_messages WHERE "messageText" <> ''''' INTO bad;
    IF bad > 0 THEN
      RAISE EXCEPTION 'viewer_channel_messages.messageText still has % non-empty rows; investigate before dropping', bad;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'viewer_channel_messages'
               AND column_name = 'badges') THEN
    EXECUTE 'SELECT count(*) FROM viewer_channel_messages WHERE badges IS NOT NULL' INTO bad;
    IF bad > 0 THEN
      RAISE EXCEPTION 'viewer_channel_messages.badges still has % non-null rows; investigate before dropping', bad;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'viewer_channel_messages'
               AND column_name = 'emotesUsed') THEN
    EXECUTE 'SELECT count(*) FROM viewer_channel_messages WHERE "emotesUsed" IS NOT NULL' INTO bad;
    IF bad > 0 THEN
      RAISE EXCEPTION 'viewer_channel_messages.emotesUsed still has % non-null rows; investigate before dropping', bad;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'cheer_events'
               AND column_name = 'message') THEN
    EXECUTE 'SELECT count(*) FROM cheer_events WHERE message IS NOT NULL' INTO bad;
    IF bad > 0 THEN
      RAISE EXCEPTION 'cheer_events.message still has % non-null rows; investigate before dropping', bad;
    END IF;
  END IF;
END $$;

-- 非午夜檢查只對仍是 timestamp 的日欄位跑（已轉 date 者跳過）。
DO $$
DECLARE
  bad bigint;
  col record;
BEGIN
  FOR col IN
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND data_type = 'timestamp without time zone'
      AND (table_name, column_name) IN (
        ('viewer_channel_daily_stats', 'date'),
        ('viewer_channel_message_daily_aggs', 'date'),
        ('subscription_snapshots', 'snapshotDate'),
        ('cheer_events', 'cheeredDate')
      )
  LOOP
    EXECUTE format(
      'SELECT count(*) FROM %I WHERE %I IS NOT NULL AND %I <> date_trunc(''day'', %I)',
      col.table_name, col.column_name, col.column_name, col.column_name
    ) INTO bad;
    IF bad > 0 THEN
      RAISE EXCEPTION '%.% has % non-midnight rows; decide manually before date conversion',
        col.table_name, col.column_name, bad;
    END IF;
  END LOOP;

  -- 歷史訂閱數是否捨棄須由使用者確認（見 migrations README 盤點節）：
  -- subsTotal/subsDelta 有非 NULL 列就中止，確認捨棄後先 UPDATE 成
  -- NULL 再重跑，不可隨刪表靜默丟掉。
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'channel_daily_stats'
               AND column_name = 'subsTotal') THEN
    EXECUTE 'SELECT count(*) FROM channel_daily_stats WHERE "subsTotal" IS NOT NULL OR "subsDelta" IS NOT NULL' INTO bad;
    IF bad > 0 THEN
      RAISE EXCEPTION 'channel_daily_stats has % rows with subsTotal/subsDelta; confirm discarding historical subscription counts before dropping', bad;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'cheer_daily_agg'
               AND column_name = 'date' AND data_type <> 'date') THEN
    EXECUTE 'SELECT count(*) FROM cheer_daily_agg WHERE date !~ ''^\d{4}-\d{2}-\d{2}$''' INTO bad;
    IF bad > 0 THEN
      RAISE EXCEPTION 'cheer_daily_agg.date has % malformed rows; decide manually before date conversion', bad;
    END IF;
  END IF;
END $$;

-- 2. 先移除將刪欄/表的數值 CHECK（DROP COLUMN/TABLE 本會連帶
-- 移除，明寫是為了讓約束清單變化可稽核）。
ALTER TABLE "stream_metrics" DROP CONSTRAINT IF EXISTS "stream_metrics_chatCount_check";
DO $$
BEGIN
  IF to_regclass('channel_daily_stats') IS NOT NULL THEN
    ALTER TABLE "channel_daily_stats" DROP CONSTRAINT IF EXISTS "channel_daily_stats_streamSeconds_check";
    ALTER TABLE "channel_daily_stats" DROP CONSTRAINT IF EXISTS "channel_daily_stats_streamCount_check";
    ALTER TABLE "channel_daily_stats" DROP CONSTRAINT IF EXISTS "channel_daily_stats_avgViewers_check";
    ALTER TABLE "channel_daily_stats" DROP CONSTRAINT IF EXISTS "channel_daily_stats_peakViewers_check";
    ALTER TABLE "channel_daily_stats" DROP CONSTRAINT IF EXISTS "channel_daily_stats_subsTotal_check";
  END IF;
END $$;

-- 3. 刪死欄、刪死表（guarded）。
ALTER TABLE "streamers" DROP COLUMN IF EXISTS "email";
ALTER TABLE "stream_metrics" DROP COLUMN IF EXISTS "chatCount";
ALTER TABLE "viewer_channel_messages" DROP COLUMN IF EXISTS "messageText";
ALTER TABLE "viewer_channel_messages" DROP COLUMN IF EXISTS "badges";
ALTER TABLE "viewer_channel_messages" DROP COLUMN IF EXISTS "emotesUsed";
ALTER TABLE "cheer_events" DROP COLUMN IF EXISTS "message";
DROP TABLE IF EXISTS "channel_daily_stats";

-- 4. 日欄位轉 date（型別已是 date 時跳過；整表重寫/鎖表，
-- 挑離峰，盤點耗時先估算）。
DO $$
DECLARE
  col record;
BEGIN
  FOR col IN
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND data_type = 'timestamp without time zone'
      AND (table_name, column_name) IN (
        ('viewer_channel_daily_stats', 'date'),
        ('viewer_channel_message_daily_aggs', 'date'),
        ('subscription_snapshots', 'snapshotDate'),
        ('cheer_events', 'cheeredDate')
      )
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ALTER COLUMN %I TYPE date USING %I::date',
      col.table_name, col.column_name, col.column_name
    );
  END LOOP;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'cheer_daily_agg'
               AND column_name = 'date' AND data_type <> 'date') THEN
    ALTER TABLE "cheer_daily_agg" ALTER COLUMN "date" TYPE date USING "date"::date;
  END IF;
END $$;

-- 轉型後更新統計，讓查詢計畫立刻用新欄位型別的直方圖。
ANALYZE "viewer_channel_daily_stats";
ANALYZE "viewer_channel_message_daily_aggs";
ANALYZE "subscription_snapshots";
ANALYZE "cheer_events";
ANALYZE "cheer_daily_agg";
