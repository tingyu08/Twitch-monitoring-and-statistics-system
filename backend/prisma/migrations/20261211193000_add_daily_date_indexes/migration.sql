-- 第 4 輪審查 Z：date 開頭的索引。
-- viewer_channel_message_daily_aggs：每小時聚合 job 的 replaceDay 做
-- DELETE ... WHERE date = <UTC 午夜>，原本只有 (viewerId, channelId, date)
-- unique，date 不在最前面，每次全表掃描且持有 advisory lock。
-- viewer_channel_daily_stats：lifetime stale 檢查以 date 查特定日（today-30/-90）。
CREATE INDEX "viewer_channel_daily_stats_date_idx" ON "viewer_channel_daily_stats"("date");
CREATE INDEX "viewer_channel_message_daily_aggs_date_idx" ON "viewer_channel_message_daily_aggs"("date");
