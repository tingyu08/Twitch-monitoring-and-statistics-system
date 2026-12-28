-- 暫停/同意/每日開關的「恢復界線」兩欄（nullable、無回填）：
-- viewers.collectionResumedAt（暫停→恢復時刻）與
-- viewer_privacy_consents.dailyWatchTimeResumedAt（每日觀看時數
-- 關→開時刻）。心跳 flush 與聊天推算重算以 consentedAt 與這兩欄
-- 的較晚者為界，拒收/排除界線前的觀看，堵擴充功能 token 過期
-- 期間本機暫存、使用者恢復或同意後才補寫的紀錄。
-- null＝從未轉換或本支上線前已轉換，不設界線、不誤殺既有流量；
-- 刻意不回填 now()，否則部署當下所有 pending 重送區段全被拒。
-- 欄名不以 collect 開頭：collect* 是十個 boolean 開關的保留前綴。
-- 加欄 IF NOT EXISTS 可重跑；等鎖上限 5 秒避免排隊擋住線上寫入。
-- 套用順序見 prisma/migrations/README.md（第三段、第 11 支）：
-- 先套本支再部署新碼，舊碼不讀寫這兩欄，套用與換版之間無不一致。
SET lock_timeout = '5s';
SET statement_timeout = '30s';

ALTER TABLE "viewers"
  ADD COLUMN IF NOT EXISTS "collectionResumedAt" TIMESTAMP(3);

ALTER TABLE "viewer_privacy_consents"
  ADD COLUMN IF NOT EXISTS "dailyWatchTimeResumedAt" TIMESTAMP(3);
