-- 第 6 輪審查 FM：聊天原文/徽章/表情無功能讀取且政策未揭露，清空既有資料；
-- 之後寫入端一律存空值（見 viewer-message.repository.ts）。
UPDATE "viewer_channel_messages"
SET "messageText" = '', "badges" = NULL, "emotesUsed" = NULL
WHERE "messageText" <> '' OR "badges" IS NOT NULL OR "emotesUsed" IS NOT NULL;
-- 執行注意（第 6 輪審查 FO）：本表保留 90 天、通常為全庫最大，單一 UPDATE
-- 會改寫每一列並持有列鎖。請先部署新版程式（寫入端改空值），再於離峰執行；
-- 大表可先手動以 WHERE id IN (SELECT id ... LIMIT 5000) 分批清空，
-- 之後本 migration 的 WHERE 幾乎 no-op，不需 resolve。
