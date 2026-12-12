-- 第 6 輪審查 EE：回填 DX 之前就已停用、但直播快取仍停在 isLive=true 的頻道。
-- DX 只在「本次被停用」時重設直播欄位並關閉 session；更早被停用的頻道
-- 不會再被 stream-status job 掃到（DS 後列表也不再向 Helix 校正），
-- 因此列表會一直顯示直播中、open session 也永遠不會關。這裡一次性補齊。
-- 順序：先關 session（條件只看 isMonitored，不依賴 isLive），再重設頻道欄位。
-- 關閉邏輯與 EB（sync-user-follows.job.ts）相同：以 stream_metrics 真平均
-- 回寫 avgViewers，沒有 metrics 時保留原值。channels 不動 "updatedAt"
-- （資料清理而非使用者操作，同 20261212000000_clear_streamer_email）。
-- 兩段都只更新符合條件的列，重跑無副作用。
-- 第 6 輪審查 EF：endedAt 不可用 NOW()——這些頻道可能停用已久，NOW() 會把時長
-- 灌成數天/數週，污染 viewer-trends 與 channel_daily_stats。改取最後一筆 metric，
-- 沒有 metric 時退回頻道 lastLiveCheckAt，再不行就等於 startedAt（時長 0）；
-- durationSeconds 用同一個 endedAt 計算。lastLiveCheckAt 會在下一段被清成 NULL，
-- 所以必須在這一段 JOIN channels 先讀出來。
UPDATE "stream_sessions" s
SET "endedAt" = e."endedAt",
  "durationSeconds" = GREATEST(
    0, FLOOR(EXTRACT(EPOCH FROM (e."endedAt" - s."startedAt")))
  )::integer,
  "avgViewers" = COALESCE(
    (
      SELECT ROUND(AVG(m."viewerCount"))::integer
      FROM "stream_metrics" m
      WHERE m."streamSessionId" = s."id"
    ),
    s."avgViewers"
  ),
  "updatedAt" = NOW()
FROM (
  SELECT ss."id",
    GREATEST(
      ss."startedAt",
      COALESCE(
        (
          SELECT MAX(m."timestamp")
          FROM "stream_metrics" m
          WHERE m."streamSessionId" = ss."id"
        ),
        c."lastLiveCheckAt",
        ss."startedAt"
      )
    ) AS "endedAt"
  FROM "stream_sessions" ss
  JOIN "channels" c ON c."id" = ss."channelId"
  WHERE ss."endedAt" IS NULL
    AND c."isMonitored" = false
) e
WHERE s."id" = e."id";

UPDATE "channels"
SET "isLive" = false,
  "currentViewerCount" = 0,
  "currentStreamStartedAt" = NULL,
  "lastLiveCheckAt" = NULL
WHERE "isMonitored" = false
  AND "isLive" = true;
