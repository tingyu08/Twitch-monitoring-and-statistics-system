# Migrations 說明（重要）

這個目錄底下的正式 migration（`20251208...` 到 `20251217...`）是
**SQLite 時期**產生的：SQL 是 SQLite 語法（例如 `DATETIME`），
`migration_lock.toml` 的 provider 也是 `sqlite`。

專案的資料庫後來遷移到 **PostgreSQL**（VPS 本機），
`backend/prisma/schema.prisma` 的 provider 是 `postgresql`。因此：

- **不要**對 PostgreSQL 執行 `prisma migrate deploy` 或 `prisma migrate dev`：
  provider 不一致會先報錯（P3019），就算繞過去，SQLite 語法的 SQL
  在 PostgreSQL 上也會失敗。
- **不要**只把 `migration_lock.toml` 的 provider 改成 `postgresql`：
  那只會讓錯誤訊息消失，migration 本身仍然套用不了。
- 現況是 **schema 變更手動套用**：部署流程沒有自動 migration
  （見 `deploy/vps/deploy.sh`），`manual_*.sql` 依各檔案說明手動執行。
- 新環境建立 schema：用 `npx prisma db push` 依 `schema.prisma` 建表，
  再依需要手動套用 `manual_*.sql`。

## 待辦：PostgreSQL baseline 重建

正式修法是重新建立 PostgreSQL 的 migration baseline（封存舊的 SQLite
migration、用 `prisma migrate diff --from-empty --to-schema-datamodel`
產生 `0_init`、在正式資料庫上 `prisma migrate resolve --applied 0_init`、
並處理 `manual_*.sql` 的歸屬）。這會動到正式資料庫的 migration
metadata，需要先確認 VPS 資料庫目前的實際 schema 與建立方式，
由維運者決定時機後再做。在那之前，維持手動套用的現況。
