-- 第 6 輪審查 GH：刪帳 claim executing 的開始時間，程序中斷殘留可逾時重試
ALTER TABLE "deletion_requests" ADD COLUMN IF NOT EXISTS "executionStartedAt" TIMESTAMP(3);
