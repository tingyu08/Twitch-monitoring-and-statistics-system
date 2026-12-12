-- 第 6 輪審查 HN：BD 之前 cheer 先 create 再 UPDATE cheeredDate，
-- UPDATE 失敗或程序中斷的列 cheeredDate 永久 NULL，被所有以
-- cheeredDate 篩選的收益統計漏掉。回補為 cheeredAt 的 UTC 日期午夜，
-- 並把非午夜的舊值正規化，避免同日多列分組不一致。
UPDATE "cheer_events"
SET "cheeredDate" = date_trunc('day', "cheeredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
WHERE "cheeredDate" IS NULL;

UPDATE "cheer_events"
SET "cheeredDate" = date_trunc('day', "cheeredDate" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
WHERE "cheeredDate" <> date_trunc('day', "cheeredDate" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
