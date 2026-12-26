-- 觀看時數拆欄：daily 新增實測（measuredWatchSeconds，extension
-- 心跳）與推算（estimatedWatchSeconds，聊天推算）兩欄，有效值
-- watchSeconds = GREATEST(measured, estimated)，同日實測不再
-- 蓋掉推算、推算也不再被實測列擋下（方案與定案見
-- docs/technical/watch-time-single-source.md）。
--
-- 回填分類：source='extension' 歸 measured，其餘（message/chat）
-- 一律歸 estimated。source 欄是後加的（DEFAULT 'chat'），更早的
-- 列全被標成 chat 且 watchSeconds 可能大於 0，chat 列不可假設
-- 為 0 秒；歸 estimated 才能不丟時數。回填只補
-- watchSeconds > GREATEST(measured, estimated) 的列且只升不降，
-- 重跑冪等；不動 updatedAt，避免每日增量 job 誤判全表有異動。
--
-- 刻意不加 watchSeconds = GREATEST(measured, estimated) 等式
-- CHECK：部署順序是先套 migration 再換版、回滾只換映像，舊碼
-- 只寫 watchSeconds，加了等式約束會讓舊映像心跳整批撞 23514
-- 被當毒丸丟棄。套用與換版之間舊碼寫出的不一致列，由新碼寫入
-- 時正規化（依 source 把 watchSeconds 併回對應欄），換版後另
-- 照 migrations/README.md 跑一次補修 UPDATE；等式 CHECK 留待
-- 新版穩定後的後續 migration。兩欄非負 CHECK 沿用 guarded add。
--
-- 三個獨立交易：加欄、回填、約束。回填先 LOCK TABLE SHARE ROW
-- EXCLUSIVE（與寫入的 ROW EXCLUSIVE 互斥、與讀取相容），避免
-- 回填 UPDATE 與心跳 flush 的列鎖互等死鎖；statement_timeout
-- 30 秒封頂，逾時大聲失敗、照 README 處理後重跑（冪等）。

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_daily_stats"
  ADD COLUMN IF NOT EXISTS "measuredWatchSeconds" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "estimatedWatchSeconds" INTEGER NOT NULL DEFAULT 0;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
LOCK TABLE "viewer_channel_daily_stats" IN SHARE ROW EXCLUSIVE MODE;
UPDATE "viewer_channel_daily_stats"
SET "measuredWatchSeconds" = CASE
      WHEN source = 'extension'
        THEN GREATEST("measuredWatchSeconds", "watchSeconds")
      ELSE "measuredWatchSeconds"
    END,
    "estimatedWatchSeconds" = CASE
      WHEN source <> 'extension'
        THEN GREATEST("estimatedWatchSeconds", "watchSeconds")
      ELSE "estimatedWatchSeconds"
    END
WHERE "watchSeconds" > GREATEST("measuredWatchSeconds", "estimatedWatchSeconds");
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_daily_stats"
  DROP CONSTRAINT IF EXISTS "viewer_channel_daily_stats_measuredWatchSeconds_check",
  DROP CONSTRAINT IF EXISTS "viewer_channel_daily_stats_estimatedWatchSeconds_check";
DO $$
DECLARE violated text;
BEGIN
  ALTER TABLE "viewer_channel_daily_stats"
    ADD CONSTRAINT "viewer_channel_daily_stats_measuredWatchSeconds_check"
      CHECK ("measuredWatchSeconds" >= 0),
    ADD CONSTRAINT "viewer_channel_daily_stats_estimatedWatchSeconds_check"
      CHECK ("estimatedWatchSeconds" >= 0);
EXCEPTION WHEN check_violation THEN
  GET STACKED DIAGNOSTICS violated = CONSTRAINT_NAME;
  RAISE WARNING '觀看時數拆欄：% 有非法既有值，兩欄非負約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）', violated;
END $$;
COMMIT;
