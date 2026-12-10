-- 第 1 輪審查 #8：暫停收集獨立旗標
-- 過去暫停收集是直接寫 `isAnonymized = true`，導致兩個問題：
-- (1) 暫停的使用者申請刪除時，executeAnonymization 的 `isAnonymized` 檢查
--     會誤判為「已被匿名化」，刪除請求永遠卡在 pending；
-- (2) 任何 ingestion 路徑都不檢查 `isAnonymized`，暫停根本沒有停止收集。
-- 新增 `collectionPaused` 後，暫停/恢復只動這個欄位，`isAnonymized` 回歸
-- 「已真正匿名化」的意思。
-- Backfill：只搬「暫停中、未真正匿名化」的現有狀態（anonymizedAt IS NULL）；
-- 已真正刪除者（anonymizedAt 非空）不動。
-- 部署時套用（本檔案僅為 migration 記錄，不會自動執行）。
ALTER TABLE "viewers" ADD COLUMN "collectionPaused" BOOLEAN NOT NULL DEFAULT false;
UPDATE "viewers"
SET "collectionPaused" = true, "isAnonymized" = false
WHERE "isAnonymized" = true AND "anonymizedAt" IS NULL;
