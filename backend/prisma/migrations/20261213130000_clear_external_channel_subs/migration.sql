-- 第 6 輪審查 KD：已匿名化（external）頻道殘留的訂閱數是收益個資，
-- 一次性清掉。正常外部頻道從未寫過 subs 欄位，清掉無影響。
UPDATE "channel_daily_stats"
SET "subsTotal" = NULL, "subsDelta" = NULL
WHERE "channelId" IN (SELECT "id" FROM "channels" WHERE "source" = 'external')
  AND ("subsTotal" IS NOT NULL OR "subsDelta" IS NOT NULL);
