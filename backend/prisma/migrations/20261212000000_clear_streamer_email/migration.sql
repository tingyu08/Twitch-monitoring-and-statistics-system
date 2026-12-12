-- 第 6 輪審查 CR：清除既有的實況主 email。
-- 登入不再請求 user:read:email，auth.service 也不再寫入 Streamer.email；
-- 這個欄位存了但從未被使用，屬於不必要持有的個資，這裡把既有值清成 NULL。
-- 欄位刻意保留（不 DROP COLUMN）：避免破壞性 schema 變更，回滾到舊版程式
-- 時舊程式仍能寫入；之後確認不再需要再另開 migration 移除欄位。
-- 只更新非 NULL 的列；不動 "updatedAt"（Prisma @updatedAt 由應用層維護，
-- 這是資料清理而非使用者操作）。重跑無副作用。
UPDATE "streamers" SET "email" = NULL WHERE "email" IS NOT NULL;
