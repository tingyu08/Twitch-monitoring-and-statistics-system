-- 第 6 輪審查 WN（ARC-11，方案 C-3）：chat 觀看時數重算待辦落 DB。
-- 以前待辦只在記憶體佇列，部署/崩潰即遺失，當天停在 0 秒或舊估算。
-- 訊息 flush 交易內 INSERT 待辦、重算交易內 DELETE，記憶體佇列每輪
-- 從本表補撈（見 backend/src/services/viewer-message.repository.ts 與
-- docs/technical/watch-time-single-source.md）。
-- 套用時機：待 VPS 先套用 migration 再部署新碼（新碼的訊息 flush 與
-- 重算交易會讀寫此表，未套用就部署會讓 flush 整批失敗重排、最終丟訊息）。
-- 只新增表，回滾舊版不受影響。
CREATE TABLE IF NOT EXISTS "watch_time_recalc_queue" (
  "viewerId" TEXT NOT NULL,
  "channelId" TEXT NOT NULL,
  "date" DATE NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "watch_time_recalc_queue_pkey" PRIMARY KEY ("viewerId", "channelId", "date")
);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'watch_time_recalc_queue_viewerId_fkey'
  ) THEN
    ALTER TABLE "watch_time_recalc_queue"
      ADD CONSTRAINT "watch_time_recalc_queue_viewerId_fkey"
      FOREIGN KEY ("viewerId") REFERENCES "viewers"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'watch_time_recalc_queue_channelId_fkey'
  ) THEN
    ALTER TABLE "watch_time_recalc_queue"
      ADD CONSTRAINT "watch_time_recalc_queue_channelId_fkey"
      FOREIGN KEY ("channelId") REFERENCES "channels"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
