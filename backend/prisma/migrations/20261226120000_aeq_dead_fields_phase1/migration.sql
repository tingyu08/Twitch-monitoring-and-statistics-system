-- AEQ（rescore-2 #57）phase 1：死欄位停寫前的相容預設。
-- 本支只為 NOT NULL 的 viewer_channel_messages."messageText" 加 DEFAULT ''，
-- 讓新碼 INSERT 不再寫該欄也能落地；不刪欄、不刪表、不轉日期型別。
-- 刪欄/刪表/日期轉型必須等本批上線穩定後 phase 2 另行部署：部署慣例是
-- 先套 migration 再換新碼，若本支直接刪欄，窗口內的舊碼（無 select 讀
-- email、flush INSERT messageText、cheer create message、streamMetric
-- create 回傳 chatCount、channel_daily_stats upsert）會整批失敗，且
-- rollback 只換映像救不了 schema。guarded/可重跑：欄不存在時跳過。
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'viewer_channel_messages'
      AND column_name = 'messageText'
  ) THEN
    ALTER TABLE "viewer_channel_messages"
      ALTER COLUMN "messageText" SET DEFAULT '';
  END IF;
END $$;
