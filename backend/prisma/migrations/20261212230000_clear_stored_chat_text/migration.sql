-- 第 6 輪審查 FM：聊天原文/徽章/表情無功能讀取且政策未揭露，清空既有資料；
-- 之後寫入端一律存空值（見 viewer-message.repository.ts）。
UPDATE "viewer_channel_messages"
SET "messageText" = '', "badges" = NULL, "emotesUsed" = NULL
WHERE "messageText" <> '' OR "badges" IS NOT NULL OR "emotesUsed" IS NOT NULL;
