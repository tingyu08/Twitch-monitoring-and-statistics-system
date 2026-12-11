-- 第 4 輪審查 Z：date 開頭的索引。
-- viewer_channel_message_daily_aggs：每小時聚合 job 的 replaceDay 做
-- DELETE ... WHERE date = <UTC 午夜>，原本只有 (viewerId, channelId, date)
-- unique，date 不在最前面，每次全表掃描且持有 advisory lock。
-- viewer_channel_daily_stats：lifetime stale 檢查以 date 查特定日（today-30/-90）。
CREATE INDEX IF NOT EXISTS "viewer_channel_daily_stats_date_idx" ON "viewer_channel_daily_stats"("date");
CREATE INDEX IF NOT EXISTS "viewer_channel_message_daily_aggs_date_idx" ON "viewer_channel_message_daily_aggs"("date");
-- 註：一般 CREATE INDEX 建置期間會擋寫入。表很大時可先在離峰手動執行
-- CREATE INDEX CONCURRENTLY IF NOT EXISTS（同名），之後 migrate deploy
-- 會因 IF NOT EXISTS 直接跳過，不需 resolve。注意：CONCURRENTLY 中途
-- 失敗會留下同名但 indisvalid=false 的索引（存在卻不被使用），手動建完
-- 先查 pg_index.indisvalid，false 就 DROP INDEX 後重建。
