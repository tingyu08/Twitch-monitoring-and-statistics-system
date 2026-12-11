# Legacy manual SQL（封存）

這個目錄封存 SQLite／Turso 時期手動套用的 SQL，2026-12-11
PostgreSQL baseline（`../migrations/0_init`）重建時從 `migrations/`
移出。

- 這些檔案的 schema 效果（建表、加欄位、索引等）已涵蓋在 `0_init` 裡，
  **不要**在新環境重跑：多數是 SQLite 語法（`PRAGMA`、`DATETIME`、
  未加引號的 camelCase 欄位名），在 PostgreSQL 上會直接失敗，
  或建出名字錯誤的欄位。
- 唯一仍有營運意義的是
  `manual_20261211_db_session_timezone_utc.sql`（DB session 時區固定為
  UTC），套用方式見 [`../migrations/README.md`](../migrations/README.md)
  的「時區」段落。
- 其餘檔案只作歷史紀錄（當年為什麼加這些索引、backfill 怎麼寫的），
  需要追溯時看 git 歷史即可。
