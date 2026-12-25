-- 第 6 輪審查 ZU（TYP-5）：有限集合 String 欄位加 DB CHECK 約束。
--
-- 值集合的單一來源是 backend/src/types/db-values.ts 的 as const 常數；
-- 本檔與常數的一致性由 db-values.test.ts 重放全部 migration 解析最終
-- 約束定義鎖定，實際生效由 db-check-constraints.pg.test.ts 查
-- pg_constraint 驗證。Prisma schema 不建模 CHECK（欄位維持 String），
-- migrate diff 不會報告這些約束，正式環境缺約束也查不出來，套用後
-- 必須照 migrations/README.md 的查詢確認 9 個約束都存在。
--
-- 設計（與 Claude 辯論共識）：
-- - 不用 Prisma enum：改欄位型別會讓非法舊值在 cast 時整支失敗，
--   client 型別變動也波及 raw SQL 的 ::text 寫法。
-- - 每張表一個獨立交易，ACCESS EXCLUSIVE 鎖不跨表累積（migration 在
--   舊版 app 服務中套用，跨表持鎖有死鎖路徑）；lock_timeout 5 秒、
--   statement_timeout 8 秒封頂持鎖時間，低於 flush 交易上限 15 秒。
-- - DROP CONSTRAINT IF EXISTS 在 DO 區塊外：重跑時先清掉舊約束
--   （含手動三段式可能留下的 NOT VALID），再 ADD 完整驗證。既有
--   資料有非法值時 ADD 拋 check_violation 被捕捉、只留 WARNING，
--   該欄維持無約束（不自動 UPDATE 清理：沒有已知的安全映射，例如
--   deletion status 未知值改 pending 可能誤刪帳號），其餘欄位照常
--   建立。刻意不留 NOT VALID 約束：它對新寫入仍強制，非法舊列
--   之後任何 UPDATE 都會整句失敗（例如 channels 批次狀態更新、
--   token 寫回），比完全不加約束更危險。
-- - 大表（messages、daily_stats）放最前面，逾時早失敗少留半套。
-- - 排除：privacy_audit_logs.action 與 data_retention_logs.action
--   不加約束——沒有依它分支的邏輯、只有匯出原樣輸出，值錯只是
--   標籤錯；約束錯卻會讓刪帳/同意/匯出交易回滾（稽核列在刪帳
--   交易內還會被 updateMany 清 IP/UA），代價不對稱。videos.type
--   是 Twitch API 原樣寫入的外部值集合，也不加。
-- - daily_stats.source 只記錄現況三值，不代表 UL 觀看時數來源
--   合併語意已決策；UL 定案若改值集合，另開 migration 調整。
--
-- 套用時機：排在既有待套 migration 之後（依時間戳），先套用再部署
-- 新碼（順序同 migrations/README.md「部署限制」）。舊碼寫入值都在
-- 集合內，先套用不影響舊版服務。失敗復原（25P02、resolve
-- --rolled-back、缺約束時清理後以 psql 補跑區塊）見 README。

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_messages"
  DROP CONSTRAINT IF EXISTS "viewer_channel_messages_messageType_check";
DO $$
BEGIN
  ALTER TABLE "viewer_channel_messages"
    ADD CONSTRAINT "viewer_channel_messages_messageType_check"
    CHECK ("messageType" IN ('CHAT', 'SUBSCRIPTION', 'CHEER', 'GIFT_SUBSCRIPTION', 'RAID'));
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'ZU: viewer_channel_messages.messageType 有非法既有值，約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）';
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "viewer_channel_daily_stats"
  DROP CONSTRAINT IF EXISTS "viewer_channel_daily_stats_source_check";
DO $$
BEGIN
  ALTER TABLE "viewer_channel_daily_stats"
    ADD CONSTRAINT "viewer_channel_daily_stats_source_check"
    CHECK ("source" IN ('chat', 'message', 'extension'));
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'ZU: viewer_channel_daily_stats.source 有非法既有值，約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）';
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "channels" DROP CONSTRAINT IF EXISTS "channels_source_check";
DO $$
BEGIN
  ALTER TABLE "channels"
    ADD CONSTRAINT "channels_source_check"
    CHECK ("source" IN ('platform', 'external'));
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'ZU: channels.source 有非法既有值，約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）';
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "twitch_tokens" DROP CONSTRAINT IF EXISTS "twitch_tokens_ownerType_check";
ALTER TABLE "twitch_tokens" DROP CONSTRAINT IF EXISTS "twitch_tokens_status_check";
DO $$
BEGIN
  ALTER TABLE "twitch_tokens"
    ADD CONSTRAINT "twitch_tokens_ownerType_check"
    CHECK ("ownerType" IN ('streamer', 'viewer'));
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'ZU: twitch_tokens.ownerType 有非法既有值，約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）';
END $$;
DO $$
BEGIN
  ALTER TABLE "twitch_tokens"
    ADD CONSTRAINT "twitch_tokens_status_check"
    CHECK ("status" IN ('active', 'expired', 'revoked', 'invalid'));
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'ZU: twitch_tokens.status 有非法既有值，約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）';
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "user_follows" DROP CONSTRAINT IF EXISTS "user_follows_userType_check";
DO $$
BEGIN
  ALTER TABLE "user_follows"
    ADD CONSTRAINT "user_follows_userType_check"
    CHECK ("userType" IN ('streamer', 'viewer'));
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'ZU: user_follows.userType 有非法既有值，約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）';
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "deletion_requests" DROP CONSTRAINT IF EXISTS "deletion_requests_status_check";
DO $$
BEGIN
  ALTER TABLE "deletion_requests"
    ADD CONSTRAINT "deletion_requests_status_check"
    CHECK ("status" IN ('pending', 'executing', 'cancelled', 'executed'));
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'ZU: deletion_requests.status 有非法既有值，約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）';
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "export_jobs" DROP CONSTRAINT IF EXISTS "export_jobs_status_check";
DO $$
BEGIN
  ALTER TABLE "export_jobs"
    ADD CONSTRAINT "export_jobs_status_check"
    CHECK ("status" IN ('pending', 'processing', 'completed', 'failed', 'expired'));
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'ZU: export_jobs.status 有非法既有值，約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）';
END $$;
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '8s';
ALTER TABLE "channel_hourly_stats" DROP CONSTRAINT IF EXISTS "channel_hourly_stats_range_check";
DO $$
BEGIN
  ALTER TABLE "channel_hourly_stats"
    ADD CONSTRAINT "channel_hourly_stats_range_check"
    CHECK ("range" IN ('7d', '30d', '90d'));
EXCEPTION WHEN check_violation THEN
  RAISE WARNING 'ZU: channel_hourly_stats.range 有非法既有值，約束未建立；清理後以 psql 補跑本區塊（見 migrations/README.md）';
END $$;
COMMIT;
