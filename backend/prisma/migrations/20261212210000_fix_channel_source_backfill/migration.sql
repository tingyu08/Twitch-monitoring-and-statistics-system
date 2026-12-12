-- 第 6 輪審查 ET：回填頻道 source / isMonitored 既有資料。
--
-- (a) 平台實況主的頻道被誤標 external 或已被停用：auth 登入 upsert 舊寫法
-- 不改 source / isMonitored，follow-sync 先建成的頻道登入後仍是 external，
-- 之後可能被 cleanup 停用（或登入前已停用就永遠不監控）。判斷平台使用者
-- 用 viewers 表：viewer 只在登入時建立，follow-sync 為外部頻道建的
-- streamer 沒有對應 viewer。不能用 twitch_tokens 判斷——登出會刪掉所有
-- token 列，登出中的實況主正是最可能被停用的一群。刪帳時 viewer 與
-- streamer 的 twitchUserId 會改成同一個匿名化 id，必須排除匿名化/已刪除
-- 的 viewer，否則已刪帳號會被誤改回 platform。停用轉啟用時以 CASE 重設
-- 直播快取（SET 引用舊列值）；不需關 session，停用頻道的 open session
-- 已由 DX / EE 關閉。
--
-- (b) 已刪帳號的頻道：刪帳舊寫法只把 streamerId 設 null、source 留
-- platform，cleanup 永遠不會停用，刪帳後仍持續監控。auth 建頻道一定帶
-- streamerId，streamerId IS NULL 的 platform 列只可能來自刪帳，改回
-- external 後比照一般外部頻道處理（有追蹤者續監控、無追蹤者由 cleanup
-- 停用）；重新登入時 auth upsert 會改回 platform。
--
-- channels 不動 "updatedAt"（資料清理而非使用者操作，同 EE / clear_streamer_email）。
-- 兩段都只更新符合條件的列，重跑無副作用。
UPDATE "channels" c
SET source = 'platform',
  "isMonitored" = true,
  "isLive" = CASE WHEN c."isMonitored" THEN c."isLive" ELSE false END,
  "currentViewerCount" = CASE WHEN c."isMonitored" THEN c."currentViewerCount" ELSE 0 END,
  "currentStreamStartedAt" = CASE WHEN c."isMonitored" THEN c."currentStreamStartedAt" ELSE NULL END,
  "lastLiveCheckAt" = CASE WHEN c."isMonitored" THEN c."lastLiveCheckAt" ELSE NULL END
FROM "streamers" s
WHERE c."streamerId" = s."id"
  AND (c.source <> 'platform' OR c."isMonitored" = false)
  AND EXISTS (
    SELECT 1 FROM "viewers" v
    WHERE v."twitchUserId" = s."twitchUserId"
      AND v."isAnonymized" = false
      AND v."deletedAt" IS NULL
  );

UPDATE "channels"
SET source = 'external'
WHERE "streamerId" IS NULL
  AND source = 'platform';
