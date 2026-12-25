-- 第 6 輪審查 WF（SEC-2）：refresh token 輪換與重用偵測的新表。
-- 每次登入建一個 family，refresh JWT 帶 fid + gen；換發原子遞增 generation，
-- 舊代次在寬限外重現視為 cookie 外洩並分級撤銷（見
-- backend/src/services/refresh-token-family.service.ts）。
-- 套用時機：待 VPS 套用（先在 VPS 套用 migration 再部署新碼；
-- 新碼登入/refresh 會讀寫此表，未套用就部署會讓登入與換發失敗）。
-- 注意：部署後舊版 refresh token（無 fid/gen）一律拒絕，
-- 全員需重新登入一次（access/extension token 用到自然到期）。
CREATE TABLE IF NOT EXISTS "refresh_token_families" (
  "id" TEXT NOT NULL,
  "viewerId" TEXT NOT NULL,
  "generation" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "rotatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "refresh_token_families_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "refresh_token_families_viewerId_idx"
  ON "refresh_token_families"("viewerId");
CREATE INDEX IF NOT EXISTS "refresh_token_families_expiresAt_idx"
  ON "refresh_token_families"("expiresAt");
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'refresh_token_families_viewerId_fkey'
  ) THEN
    ALTER TABLE "refresh_token_families"
      ADD CONSTRAINT "refresh_token_families_viewerId_fkey"
      FOREIGN KEY ("viewerId") REFERENCES "viewers"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
