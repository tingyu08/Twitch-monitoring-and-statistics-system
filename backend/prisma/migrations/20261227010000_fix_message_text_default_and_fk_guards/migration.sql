-- 修復前一支死欄位 phase 1 migration 的 guard schema 假設，並補齊
-- 同類 FK guard 的漏建。
--
-- 20261226120000 的 guard 寫死 information_schema.columns
-- table_schema = 'public'：正式環境（public）正常，但任何非 public
-- schema 部署（或整合測試在隔離 schema 重放全部 migration）會靜默
-- 跳過，viewer_channel_messages."messageText" 沒有 DEFAULT ''，
-- 而現行 flush INSERT 已停寫該欄，整批撞 NOT NULL 失敗、重試後
-- 丟棄訊息。本支不加 guard 直接 SET DEFAULT：欄位必定存在（刪欄
-- 在 phase 2）、SET DEFAULT 本身冪等，找不到表就該大聲失敗，
-- 不能再靜默跳過。已套用前一支的環境跑本支等同 no-op。
--
-- 另兩支 migration 的 FK guard 只比 pg_constraint.conname：
-- pg_constraint 涵蓋整個資料庫，同名約束存在於其他 schema 時
-- 會靜默跳過本 schema 的 FK（整合測試多個 schema 共用同一 DB
-- 時實際發生）。本支以 conrelid 限定本表重新檢查、缺了就補建；
-- 正式環境 FK 已存在時為 no-op。
--
-- 每張表一個獨立交易，ACCESS EXCLUSIVE 鎖不跨表累積；
-- lock_timeout 5 秒、statement_timeout 8 秒封頂持鎖時間（同
-- CHECK 約束 migration 慣例）。FK 補建需全表驗證掃描，逾時會
-- 大聲失敗，依 migrations/README.md 處理後重跑（冪等）。
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_messages"
  ALTER COLUMN "messageText" SET DEFAULT '';
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"refresh_token_families"'::regclass
      AND conname = 'refresh_token_families_viewerId_fkey'
  ) THEN
    ALTER TABLE "refresh_token_families"
      ADD CONSTRAINT "refresh_token_families_viewerId_fkey"
      FOREIGN KEY ("viewerId") REFERENCES "viewers"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"watch_time_recalc_queue"'::regclass
      AND conname = 'watch_time_recalc_queue_viewerId_fkey'
  ) THEN
    ALTER TABLE "watch_time_recalc_queue"
      ADD CONSTRAINT "watch_time_recalc_queue_viewerId_fkey"
      FOREIGN KEY ("viewerId") REFERENCES "viewers"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = '"watch_time_recalc_queue"'::regclass
      AND conname = 'watch_time_recalc_queue_channelId_fkey'
  ) THEN
    ALTER TABLE "watch_time_recalc_queue"
      ADD CONSTRAINT "watch_time_recalc_queue_channelId_fkey"
      FOREIGN KEY ("channelId") REFERENCES "channels"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
COMMIT;
