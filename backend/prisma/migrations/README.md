# Migrations 說明

`0_init` 是 PostgreSQL 的 baseline migration（2026-12-11 重建），
由當時的 `backend/prisma/schema.prisma` 以
`prisma migrate diff --from-empty --to-schema prisma/schema.prisma --script`
產生。SQLite 時期的舊 migration 已移除；當年手動套用的 SQL 封存在
[`../legacy-manual-sql/`](../legacy-manual-sql/)，其 schema 效果已涵蓋在
`0_init` 裡，**不要**在新環境重跑那些檔案（多數是 SQLite 語法，
在 PostgreSQL 上會失敗或建出錯誤欄位）。

## 新環境建立 schema

```bash
cd backend
npx prisma migrate deploy
```

不要用 `prisma db push` 建正式環境的 schema（不會留下 migration 紀錄）。
建好後，另外手動處理 DB session 時區（見下方「時區」）。

## 既有正式資料庫（VPS）首次接上 baseline

正式資料庫在 baseline 重建之前就已存在且有資料，**不要**直接跑
`migrate deploy`——它會真的執行 `0_init` 的建表 SQL，因表已存在而失敗，
並留下一筆失敗紀錄。要先把 `0_init` 標記為已套用。順序如下，
全程在 VPS 上執行。不要先部署含 `0_init` 的版本：未接 baseline 時
migration 守衛（RN 入口檢查／QA 健康檢查）會擋下部署，舊容器映像也沒有
`0_init` 目錄，在舊容器跑 `resolve` 會失敗。第 3、5、6 步改用一次性容器，
把含 `0_init` 的 release（`~/twitch-release`，部署被 RN 中止後仍保留新版；
若尚未收到，手動把該版 git archive 解到該目錄）的 prisma 目錄掛進去。
`$DB_URL` 換成正式資料庫的連線字串；
PostgreSQL 若在 compose 裡，psql 改用 `docker compose exec <db服務> psql ...`。

```sh
# 1. 備份，並確認備份可讀
pg_dump -Fc -f ~/backups/twitch_$(date -u +%Y%m%dT%H%M%SZ).dump "$DB_URL"
pg_restore -l ~/backups/twitch_*.dump | head

# 2. 檢查 migration 紀錄表（唯讀）
psql "$DB_URL" -c "SELECT to_regclass('public._prisma_migrations');"
# 若不是 NULL，再看內容：
psql "$DB_URL" -c '\d public._prisma_migrations'
psql "$DB_URL" -c "SELECT migration_name, started_at, finished_at, rolled_back_at
                   FROM public._prisma_migrations ORDER BY started_at;"

# 3. 比對正式 DB 與 schema（唯讀，不寫入 DB）
#    注意（第 4 輪審查 Z）：0_init 之後若已有新 migration（例如
#    20261211193000_add_daily_date_indexes），schema 會比正式 DB 多出那些
#    migration 的變更，這一步 exit 2 且 diff 只有那些變更，是預期內的：
#    先完成下方 resolve 0_init，再跑 migrate deploy 把後續 migration 補上。
#    若 diff 出現後續 migration 以外的差異，先停下處理，不要 resolve。
#    在只有 0_init 的版本上做 baseline 時，這一步應為 exit 0（空 diff）。
cd ~/twitch && docker compose run --rm --no-deps \
  -v "$HOME/twitch-release/backend/prisma:/src/backend/prisma:ro" \
  -w /src/backend twitch-backend npx prisma migrate diff \
  --from-config-datasource --to-schema prisma/schema.prisma --script --exit-code
```

第 2 步的結果分三種：

- **表不存在**：直接跳到第 5 步，`resolve` 會自動建表。
- **表裡只有舊 SQLite migration 的 5 筆紀錄**
  （`20251208080907_init`、`20251211_viewer_consent`、
  `20251215053159_add_viewer_messages`、`20251216035751_add_lifetime_stats`、
  `20251217060327_add_privacy_controls`）：
  先匯出留底，再整張表 DROP（不用 DELETE——若這張表是從 SQLite
  連資料複製過來的，欄位型別可能不對），讓 `resolve` 重建：

  ```sh
  # 4. 匯出舊紀錄後移除整張表（有預期外的列就中止）
  psql "$DB_URL" -c "\copy (SELECT * FROM public._prisma_migrations) TO '$HOME/backups/prisma_migrations_legacy.csv' CSV HEADER"
  psql "$DB_URL" -v ON_ERROR_STOP=1 <<'SQL'
  BEGIN;
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM public._prisma_migrations
               WHERE migration_name NOT IN ('20251208080907_init','20251211_viewer_consent',
                 '20251215053159_add_viewer_messages','20251216035751_add_lifetime_stats',
                 '20251217060327_add_privacy_controls')) THEN
      RAISE EXCEPTION 'unexpected rows in _prisma_migrations, abort';
    END IF;
  END $$;
  DROP TABLE public._prisma_migrations;
  COMMIT;
  SQL
  ```

- **有其他名稱的紀錄（包括 `0_init`）**：停下調查，不要繼續。

```sh
# 5. 標記 baseline 為已套用（不執行建表 SQL；一次性容器掛新版 prisma 目錄，
#    不要在舊容器跑——舊映像沒有 0_init 目錄）
cd ~/twitch && docker compose run --rm --no-deps \
  -v "$HOME/twitch-release/backend/prisma:/src/backend/prisma:ro" \
  -w /src/backend twitch-backend npx prisma migrate resolve --applied 0_init

# 6. 確認結果，並套用 0_init 之後的 migration（若有；同樣掛新版目錄，
#    用舊映像目錄會誤報無待套用且 exit 0）
cd ~/twitch && docker compose run --rm --no-deps \
  -v "$HOME/twitch-release/backend/prisma:/src/backend/prisma:ro" \
  -w /src/backend twitch-backend npx prisma migrate status
cd ~/twitch && docker compose run --rm --no-deps \
  -v "$HOME/twitch-release/backend/prisma:/src/backend/prisma:ro" \
  -w /src/backend twitch-backend npx prisma migrate deploy
cd ~/twitch && docker compose run --rm --no-deps \
  -v "$HOME/twitch-release/backend/prisma:/src/backend/prisma:ro" \
  -w /src/backend twitch-backend npx prisma migrate status   # 預期 up to date
```

注意：上面第 6 步的 `migrate deploy` 會一次套完目錄內所有待套
migration。待套清單含需分段套用者（見下方分段流程）時
不要照跑，改用專用目錄分批套用。

注意：`resolve` 之後不要再修改 `0_init/migration.sql`——checksum 已記錄，
改了之後 `migrate dev` 會報「modified after applied」。schema 之後的變更
一律新增 migration。

## 時區（手動，不在 baseline 裡）

DB session 時區必須是 UTC，理由見
[`../legacy-manual-sql/manual_20261211_db_session_timezone_utc.sql`](../legacy-manual-sql/manual_20261211_db_session_timezone_utc.sql)。
這支刻意不併入 `0_init`：正式 DB 的 baseline 是用 resolve 標記、不會執行，
併入也幫不到正式環境；且 `ALTER ROLE CURRENT_USER` 套用的是執行
migration 的角色，未必是 app 執行時的角色。後端啟動時
（`backend/src/db/prisma.ts` 的 `checkSessionTimeZone`）只檢查並在
非 UTC 時寫 error log，**不會自動修正、也不會擋啟動**，所以時區
必須人工設好，不能靠程式兜底。依環境分兩種處理，不要混用：

- **新環境（尚無資料）**：直接設定，不要「不是 UTC 就停下」。
  以 app 實際連線的角色執行（角色名換成實際值，不要用
  `CURRENT_USER` 猜）：

  ```sql
  ALTER ROLE <app_role> SET timezone = 'UTC';
  ```

  設定只對**新連線**生效：重啟後端（或重建容器）後，用 app 的
  連線確認 `SHOW TimeZone` 為 `UTC`／`Etc/UTC`，且啟動 log 無
  session 時區 error。用 compose 範本建置時 DB 已設 `TZ/PGTZ=UTC`，
  仍要做這次確認。
- **既有正式 DB（已有資料）**：先 `SHOW TimeZone`。已是 UTC 才
  執行 legacy SQL 當防護；不是 UTC 先停下——既有 `timestamp(3)`
  資料可能已依舊時區漂移，改設定前要先評估資料遷移，
  直接改會讓新舊資料口徑不一致。

## 本機開發

`prisma migrate dev` 需要 shadow database：開發用角色要有 `CREATEDB`
權限，或在 `backend/prisma.config.ts` 設定 `datasource.shadowDatabaseUrl`
指向一個可丟棄的資料庫。

## 部署限制

`deploy/vps/deploy_entry.sh`（VPS 部署入口）不會跑 migration，回滾也不會倒回 schema。
第 6 輪審查 QA 起，production 健康檢查會比對映像內 migrations 目錄與
`_prisma_migrations`：有未套用的 migration 時 `/api/health` 回 503，部署自動
回滾到舊版。因此順序必須是「先套用 migration，再部署新碼」：

1. 用「含新 migration 的映像」的一次性容器對正式 DB 跑 migrate deploy
   （prisma CLI 在 backend dependencies，正式映像內有固定版本）：
   RN 中止後 `latest` 與 `~/twitch/src` 已還原舊版，只有
   `~/twitch-release` 仍是新版，必須把它的 prisma 目錄掛進容器：
   `cd ~/twitch && docker compose run --rm --no-deps -v "$HOME/twitch-release/backend/prisma:/src/backend/prisma:ro" -w /src/backend twitch-backend npx prisma migrate deploy`。
   不要用舊映像的目錄跑（會誤判無待套用且 exit 0）。套完再重新部署。
   deploy_entry 換版前會先檢查未套用 migration 並中止（需人工重裝入口）。
   **警告**：`~/twitch-release` 的內容是最後一次送進入入口的 tar，
   入口在檢查 migration 之前就換掉該目錄；待套清單含需分段套用者
   （刪欄、刪表等不可逆變更）時，照上面單一指令會一次套完所有
   待套、跳過分段。現有 11 支已全套、沒有待套；日後新增需分段
   套用者時，比照下方
   「migration 分段套用順序（三段加 stage4）」用專用目錄分批套用，
   不要照部署 log 印的單一指令執行。
2. 確認套用完成後再 push／觸發部署。FM/HD/CR/RR（20261224020000_clear_cheer_event_messages）/SM（20261224030000_clear_audit_ip_ua_anonymized）清除型 migration
   若在舊碼仍寫入期間套用，上線後補跑一次其 UPDATE（可重跑）。

## CHECK 約束 migration（20261226020000，ZU）套用與復原

`20261226020000_add_db_value_check_constraints` 為 9 個有限集合欄位加
CHECK 約束（值集合見 `backend/src/types/db-values.ts`）。Prisma schema
不建模 CHECK，`migrate diff` 查不出約束缺失，「migration 已套用」不等於
「約束存在」，套用前後都要人工確認：

1. 套用前唯讀盤點（舊版 app 服務中可跑）：先
   `SET max_parallel_workers_per_gather = 0;` 再 `\timing on`，逐欄
   `SELECT <欄位>, COUNT(*) FROM <表> GROUP BY 1;`（channels.source、
   viewer_channel_daily_stats.source、viewer_channel_messages."messageType"、
   twitch_tokens."ownerType"/status、user_follows."userType"、
   deletion_requests.status、export_jobs.status、
   channel_hourly_stats."range"）。出現集合外的值先由人決定清理方式，
   不要自動 UPDATE；盤點耗時可粗估 ADD CONSTRAINT 的持鎖時間
   （migration 內 statement_timeout 8 秒封頂）。
2. 照「部署限制」順序套用（排在先前待套 migration 之後）。每張表一個
   獨立交易；某欄有非法既有值時該約束不建立、只留 WARNING（psql 以外
   的輸出多半看不到，PostgreSQL server log 會記），其餘約束照常建立，
   migration 本身仍算套用成功。
3. 套用後確認 9 個約束都在且已驗證（AAD 的
   `20261226030000` 套用後同一查詢會列出共 70 個，含數值範圍
   約束 61 個（phase 2 後共 64 個、拆欄 migration 後共 66 個），見下一節）：

   ```sql
   SELECT rel.relname, con.conname, con.convalidated
     FROM pg_constraint con
     JOIN pg_class rel ON rel.oid = con.conrelid
     JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public' AND con.contype = 'c'
    ORDER BY 1, 2;
   ```

   缺哪個約束：清理該欄非法值後，用 psql 執行 migration.sql 中該表
   的區塊（BEGIN 到 COMMIT）補建，再重跑上面的查詢。Prisma 不會重跑
   已套用的 migration；日後若有新 migration 改過同一約束，補跑最新
   那支的區塊。
4. 套用中途失敗（等鎖逾時 55P03、掃描逾時 57014）：錯誤可能被
   「current transaction is aborted」（25P02）蓋掉，先看 PostgreSQL
   log 找真正原因。已提交的表不會回滾（每表獨立交易），執行
   `npx prisma migrate resolve --rolled-back 20261226020000_add_db_value_check_constraints`
   後重跑 migrate deploy 即可，區塊冪等（DROP IF EXISTS 後重建）。
   若 viewer_channel_messages 因掃描逾時反覆失敗，改以 psql 手動
   三段式建該約束（ADD ... NOT VALID 後 VALIDATE，VALIDATE 掃描不擋
   寫入；驗證失敗代表有非法值，先清理再 VALIDATE，不要留下
   NOT VALID 約束），建好後
   `npx prisma migrate resolve --applied 20261226020000_add_db_value_check_constraints`
   並以第 3 步查詢確認齊全（AAD 套用後共 70 個，phase 2 後 64 個、拆欄後 66 個）。

## 數值範圍 CHECK 約束 migration（20261226030000，AAD）套用與復原

`20261226030000_add_numeric_range_check_constraints` 為 61 個數值
欄位、20 張表加每欄一個範圍約束（現行清單見
`backend/src/types/db-values.ts` 的 `NUMERIC_RANGE_CHECKS`：
phase 2 刪 6 欄、拆欄加 2 欄後共 57 欄、19 表；排除
3 欄與理由見同檔 `NUMERIC_RANGE_EXCLUSIONS`）。與 ZU 相同，
Prisma 不建模 CHECK，套用前後都要人工確認；排在 ZU 之後、挑
離峰套用（20 張表，撞等鎖逾時的機會比 ZU 高，失敗重跑從第一
張表開始、區塊冪等）。

1. 套用前唯讀盤點（舊版 app 服務中可跑）：先
   `SET max_parallel_workers_per_gather = 0;` 再 `\timing on`，
   逐表跑下面 20 行（每欄回傳違規筆數，NULL 不計入；盤點耗時
   可粗估 ADD CONSTRAINT 的持鎖時間，migration 內
   statement_timeout 8 秒封頂）：

   ```sql
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("bitsAmount" >= 0)) AS "bitsAmount" FROM "viewer_channel_messages";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("watchSeconds" >= 0)) AS "watchSeconds", count(*) FILTER (WHERE NOT ("measuredWatchSeconds" >= 0)) AS "measuredWatchSeconds", count(*) FILTER (WHERE NOT ("estimatedWatchSeconds" >= 0)) AS "estimatedWatchSeconds", count(*) FILTER (WHERE NOT ("messageCount" >= 0)) AS "messageCount", count(*) FILTER (WHERE NOT ("emoteCount" >= 0)) AS "emoteCount" FROM "viewer_channel_daily_stats";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("totalMessages" >= 0)) AS "totalMessages", count(*) FILTER (WHERE NOT ("chatMessages" >= 0)) AS "chatMessages", count(*) FILTER (WHERE NOT ("subscriptions" >= 0)) AS "subscriptions", count(*) FILTER (WHERE NOT ("cheers" >= 0)) AS "cheers", count(*) FILTER (WHERE NOT ("giftSubs" >= 0)) AS "giftSubs", count(*) FILTER (WHERE NOT ("raids" >= 0)) AS "raids", count(*) FILTER (WHERE NOT ("totalBits" >= 0)) AS "totalBits" FROM "viewer_channel_message_daily_aggs";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("viewerCount" >= 0)) AS "viewerCount" FROM "stream_metrics";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("avgViewers" >= 0)) AS "avgViewers", count(*) FILTER (WHERE NOT ("peakViewers" >= 0)) AS "peakViewers", count(*) FILTER (WHERE NOT ("durationSeconds" >= 0)) AS "durationSeconds" FROM "stream_sessions";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("streamSeconds" >= 0)) AS "streamSeconds", count(*) FILTER (WHERE NOT ("streamCount" >= 0)) AS "streamCount", count(*) FILTER (WHERE NOT ("avgViewers" >= 0)) AS "avgViewers", count(*) FILTER (WHERE NOT ("peakViewers" >= 0)) AS "peakViewers", count(*) FILTER (WHERE NOT ("subsTotal" >= 0)) AS "subsTotal" FROM "channel_daily_stats";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("totalWatchTimeMinutes" >= 0)) AS "totalWatchTimeMinutes", count(*) FILTER (WHERE NOT ("totalSessions" >= 0)) AS "totalSessions", count(*) FILTER (WHERE NOT ("avgSessionMinutes" >= 0)) AS "avgSessionMinutes", count(*) FILTER (WHERE NOT ("totalMessages" >= 0)) AS "totalMessages", count(*) FILTER (WHERE NOT ("totalChatMessages" >= 0)) AS "totalChatMessages", count(*) FILTER (WHERE NOT ("totalSubscriptions" >= 0)) AS "totalSubscriptions", count(*) FILTER (WHERE NOT ("totalCheers" >= 0)) AS "totalCheers", count(*) FILTER (WHERE NOT ("totalBits" >= 0)) AS "totalBits", count(*) FILTER (WHERE NOT ("trackingDays" >= 0)) AS "trackingDays", count(*) FILTER (WHERE NOT ("longestStreakDays" >= 0)) AS "longestStreakDays", count(*) FILTER (WHERE NOT ("currentStreakDays" >= 0)) AS "currentStreakDays", count(*) FILTER (WHERE NOT ("activeDaysLast30" >= 0)) AS "activeDaysLast30", count(*) FILTER (WHERE NOT ("activeDaysLast90" >= 0)) AS "activeDaysLast90", count(*) FILTER (WHERE NOT ("mostActiveMonthCount" >= 0)) AS "mostActiveMonthCount", count(*) FILTER (WHERE NOT ("watchTimePercentile" >= 0 AND "watchTimePercentile" <= 100)) AS "watchTimePercentile", count(*) FILTER (WHERE NOT ("messagePercentile" >= 0 AND "messagePercentile" <= 100)) AS "messagePercentile" FROM "viewer_channel_lifetime_stats";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("currentViewerCount" >= 0)) AS "currentViewerCount" FROM "channels";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("viewerCount" >= 0)) AS "viewerCount", count(*) FILTER (WHERE NOT ("totalWatchMin" >= 0)) AS "totalWatchMin", count(*) FILTER (WHERE NOT ("messageCount" >= 0)) AS "messageCount" FROM "viewer_channel_summary";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("dayOfWeek" >= 0 AND "dayOfWeek" <= 6)) AS "dayOfWeek", count(*) FILTER (WHERE NOT ("hour" >= 0 AND "hour" <= 23)) AS "hour", count(*) FILTER (WHERE NOT ("totalHours" >= 0 AND "totalHours" < 'Infinity'::float8)) AS "totalHours" FROM "channel_hourly_stats";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("durationSeconds" >= 1 AND "durationSeconds" <= 3600)) AS "durationSeconds" FROM "extension_heartbeat_dedups";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("failureCount" >= 0)) AS "failureCount" FROM "twitch_tokens";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("channelCount" >= 0)) AS "channelCount" FROM "listener_instances";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("viewCount" >= 0)) AS "viewCount" FROM "videos";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("viewCount" >= 0)) AS "viewCount", count(*) FILTER (WHERE NOT ("duration" >= 0 AND "duration" < 'Infinity'::float8)) AS "duration" FROM "clips";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("viewCount" >= 0)) AS "viewCount" FROM "viewer_channel_videos";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("viewCount" >= 0)) AS "viewCount", count(*) FILTER (WHERE NOT ("duration" >= 0 AND "duration" < 'Infinity'::float8)) AS "duration" FROM "viewer_channel_clips";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("tier1Count" >= 0)) AS "tier1Count", count(*) FILTER (WHERE NOT ("tier2Count" >= 0)) AS "tier2Count", count(*) FILTER (WHERE NOT ("tier3Count" >= 0)) AS "tier3Count", count(*) FILTER (WHERE NOT ("totalSubscribers" >= 0)) AS "totalSubscribers", count(*) FILTER (WHERE NOT ("estimatedRevenue" >= 0 AND "estimatedRevenue" < 'Infinity'::float8)) AS "estimatedRevenue" FROM "subscription_snapshots";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("bits" >= 0)) AS "bits" FROM "cheer_events";
   SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("totalBits" >= 0)) AS "totalBits", count(*) FILTER (WHERE NOT ("eventCount" >= 0)) AS "eventCount" FROM "cheer_daily_agg";
   ```

   注意：上列 20 行中 19 行由 `NUMERIC_RANGE_CHECKS` 現行
   清單產生（57 欄；phase 2 已刪的 6 欄不在內），
   `channel_daily_stats` 那行是 phase 2 前的額外盤點。第一段套用時
   `20261226030000` 仍會為 `stream_metrics."chatCount"` 與
   `channel_daily_stats` 五欄建 CHECK（共 61 個），套用前
   另跑下面這行盤點 `chatCount`（其餘 5 欄由上列 `channel_daily_stats` 行涵蓋；phase 2 後欄位已刪、跳過）：
   `SELECT count(*) FILTER (WHERE NOT ("chatCount" >= 0)) AS "chatCount" FROM "stream_metrics";`
   `viewer_channel_daily_stats` 那行含拆欄兩欄，第 10 支
   （`20261227030000`）套用前該表改跑不含兩欄的版本：
   `SELECT count(*) AS total, count(*) FILTER (WHERE NOT ("watchSeconds" >= 0)) AS "watchSeconds", count(*) FILTER (WHERE NOT ("messageCount" >= 0)) AS "messageCount", count(*) FILTER (WHERE NOT ("emoteCount" >= 0)) AS "emoteCount" FROM "viewer_channel_daily_stats";`
   有違規的欄位先由人決定清理方式，不要自動 UPDATE。已知可能
   有歷史負值的是 `stream_sessions."durationSeconds"`（舊
   EventSub offline 未夾值）；確認要清理時可用：

   ```sql
   UPDATE stream_sessions
      SET "endedAt" = GREATEST("endedAt", "startedAt"),
          "durationSeconds" = 0,
          "updatedAt" = NOW() AT TIME ZONE 'UTC'
    WHERE "durationSeconds" < 0;
   ```

   另外確認正式環境版本：若仍是未夾值的舊版 EventSub 寫法，
   約束上線後時鐘偏差造成的負時長會讓該交易失敗（排程之後應
   會補關場次）；新版 `stream-session.service` 已保證非負，
   `currentViewerCount` 的來源也已在 twitch-helix 夾成非負。
2. 照「部署限制」順序套用。每張表一個獨立交易
   （`stream_sessions` 兩個：`durationSeconds` 獨立，避免歷史
   負值連累 avg/peakViewers）；某表有非法既有值時該表數值約束
   全未建立、只留 WARNING（WARNING 只指出第一個違規約束名，
   完整清單以第 1 步盤點為準；psql 以外的輸出多半看不到，
   PostgreSQL server log 會記），其餘表照常，migration 本身
   仍算套用成功。
3. 套用後以上一節第 3 步的查詢確認共 70 個約束（phase 2 後 64 個、拆欄 migration 後 66 個；ZU 9 個 +
   AAD 61 個）都在且 `convalidated` 為 true。缺哪張表的約束：
   清理該表違規值後，用 psql 執行 migration.sql 中該表的區塊
   （BEGIN 到 COMMIT）補建，再重跑查詢。Prisma 不會重跑已套用
   的 migration；日後若有新 migration 改過同一約束，補跑最新
   那支的區塊。
4. 套用中途失敗（等鎖逾時 55P03、掃描逾時 57014）：同上一節
   第 4 步，先看 PostgreSQL log 找真正原因，執行
   `npx prisma migrate resolve --rolled-back 20261226030000_add_numeric_range_check_constraints`
   後重跑 migrate deploy。

## AEQ 死欄位 phase 1（20261226120000）與 phase 2 前置盤點

AEQ（rescore-2 #56/#57）分兩次部署，不可合併：

- **phase 1（本批）**：程式停讀寫死欄位/死表，schema 以 `@ignore`/
  `@@ignore` 讓 Prisma client 不碰它們；migration
  `20261226120000_aeq_dead_fields_phase1` 只為 NOT NULL 的
  `viewer_channel_messages."messageText"` 加 `DEFAULT ''`（guarded、
  可重跑）。例外只有隱私路徑：匯出以 raw SQL 保留
  `channel_daily_stats` 歷史列，刪帳以 raw SQL 清 legacy
  `email`/`message`/`subsTotal`/`subsDelta`，避免停讀寫後殘留個資。
- **phase 2（本批上線穩定後，另一個 commit/部署）**：才刪欄、刪表、
  轉日期型別。理由：部署順序是先套 migration 再換新碼；若 phase 1
  直接刪，窗口內舊碼的 flush INSERT、EventSub cheer、登入 upsert、
  streamMetric create、channel daily upsert 會失敗，且 rollback 只換
  映像救不了 schema。phase 2 時 rollback 目標已是 phase 1 相容版本。

### #56 留言數來源盤點（唯讀，先跑再決定是否修歷史資料）

同頁留言數已統一讀 `viewer_channel_message_daily_aggs.totalMessages`
（不再 fallback `viewer_channel_daily_stats.messageCount`）。舊日子
可能因舊雙寫讓 aggs 約為 daily 兩倍；raw messages 只留 90 天、無法
重建，**不要**自動把 daily 對齊 aggs，也不要在未盤點前反向覆寫。
先唯讀盤點，確認翻倍範圍後由使用者決定是否以 daily 修 aggs：

```sql
SELECT to_char(d.date,'YYYY-MM') AS month,
  count(*) FILTER (WHERE a.id IS NULL AND d."messageCount" > 0) AS no_agg,
  count(*) FILTER (WHERE a."totalMessages" = d."messageCount") AS same,
  count(*) FILTER (WHERE d."messageCount" > 0 AND a."totalMessages" = 2*d."messageCount") AS doubled,
  count(*) FILTER (WHERE a."totalMessages" NOT IN (d."messageCount", 2*d."messageCount")) AS other
FROM viewer_channel_daily_stats d
LEFT JOIN viewer_channel_message_daily_aggs a USING ("viewerId","channelId",date)
GROUP BY 1 ORDER BY 1;
```

注意快取 TTL 不同，aggregate job 修正後短暫仍可能看到舊值；這不是
來源不一致，勿據此重跑對帳寫入。

### #57 phase 2 前唯讀盤點

```sql
-- channel_daily_stats 歷史訂閱數：決定遷移或捨棄前先看筆數/日期範圍。
-- 不要直接遷入 subscription_snapshots（tier 全 0、total > 0 會污染
-- 收益總覽/趨勢/CSV）；趨勢最多看 90 天，太舊的列通常可隨刪表捨棄，
-- 但須由使用者確認。
SELECT count(*) AS total,
       count(*) FILTER (WHERE "subsTotal" IS NOT NULL) AS subs_non_null,
       count(*) FILTER (WHERE "subsDelta" IS NOT NULL) AS subs_delta_non_null,
       min(date) FILTER (WHERE "subsTotal" IS NOT NULL) AS subs_min_date,
       max(date) FILTER (WHERE "subsTotal" IS NOT NULL) AS subs_max_date
FROM channel_daily_stats;

-- 死欄非空/非預設盤點（預期皆 0；非 0 先查來源，不要直接刪欄丟資料）
SELECT count(*) FILTER (WHERE email IS NOT NULL) AS streamer_email_non_null FROM streamers;
SELECT count(*) FILTER (WHERE "chatCount" IS NOT NULL AND "chatCount" <> 0) AS chat_count_non_default FROM stream_metrics;
SELECT count(*) FILTER (WHERE "messageText" <> '') AS message_text_non_empty,
       count(*) FILTER (WHERE badges IS NOT NULL) AS badges_non_null,
       count(*) FILTER (WHERE "emotesUsed" IS NOT NULL) AS emotes_non_null
FROM viewer_channel_messages;
SELECT count(*) FILTER (WHERE message IS NOT NULL) AS cheer_message_non_null FROM cheer_events;

-- 日期型別盤點：timestamp 日欄位須全為 UTC 午夜，cheer_daily_agg.date
-- 須全為 YYYY-MM-DD；有非午夜/壞格式先人工決定，不要自動截斷。
SELECT 'viewer_channel_daily_stats' AS tbl, count(*) AS non_midnight
FROM viewer_channel_daily_stats WHERE date <> date_trunc('day', date)
UNION ALL
SELECT 'viewer_channel_message_daily_aggs', count(*)
FROM viewer_channel_message_daily_aggs WHERE date <> date_trunc('day', date)
UNION ALL
SELECT 'subscription_snapshots', count(*)
FROM subscription_snapshots WHERE "snapshotDate" <> date_trunc('day', "snapshotDate")
UNION ALL
SELECT 'cheer_events', count(*)
FROM cheer_events WHERE "cheeredDate" IS NOT NULL AND "cheeredDate" <> date_trunc('day', "cheeredDate");
SELECT count(*) AS bad_cheer_agg_date
FROM cheer_daily_agg WHERE date !~ '^\d{4}-\d{2}-\d{2}$';
```

### phase 2（20261227020000_dead_fields_phase2）套用順序

phase 2 已實作：程式移除匯出 `channel_daily_stats` raw 查詢
（改輸出空陣列）、刪帳三處 legacy raw scrub、孤兒頻道清除的
`channel_daily_stats` 參照條件；schema 移除 `@ignore` 欄位、
`ChannelDailyStat` model 與 `Channel.dailyStats` relation，
日欄位加 `@db.Date`；`db-values.ts` 清單同步移除 6 個數值
CHECK，約束總數 70→64（數值範圍 61→55 + 有限集合 9）。
時間戳排在 `20261227010000_fix_message_text_default_and_fk_guards`
之後、`20261227030000_watch_time_measured_estimated_split`
（觀看時數拆欄）之前：fix_guards 要先對 `messageText` 補
DEFAULT，本支才刪該欄；拆欄排在本支之後，套用順序不可顛倒。

套用順序（不可跳步）：

1. 確認 phase 1 版已上線穩定（新碼不再讀寫死欄/死表）。
   現況：含本支與拆欄的 commit 都已進 main 並 push，無法再靠
   分段 push 控制套用範圍（舊文件寫的 `git push origin
   <stage>:main` 會因非 fast-forward 被拒，不要照做）。
   改用下方「migration 分段套用順序（三段加 stage4）」的專用目錄
   分批套用（前三段已於 2026-12-29 完成）：第一段只套前 8 支
   並手動部署不含本支的 commit，第二段才用只含本支、不含
   拆欄的專用目錄套第 9 支並手動部署對應 commit，第三段
   才套拆欄。含本支的
   release 一旦 `migrate deploy` 就會一次套完所有待套
   migration（含拆欄），所以分段期間一律不用
   `~/twitch-release`、不照部署 log 的單一指令套用。
2. 備份並確認備份可讀（見「既有正式資料庫」第 1 步）。
3. 跑上方「phase 2 前唯讀盤點」：死欄非空/非預設須全為 0、
   日期須全為 UTC 午夜、`cheer_daily_agg.date` 須全為
   YYYY-MM-DD；`channel_daily_stats` 歷史 `subsTotal`/
   `subsDelta` 非 NULL 筆數須經使用者確認捨棄（趨勢最多看
   90 天、太舊的列通常可捨棄，但不可默認）。非 0 先人工
   決定，不要直接套用——migration 內建同樣守衛（含歷史
   訂閱數），壞資料會 RAISE 中止整支（不會靜默截斷或丟
   資料）；確認捨棄後先把 `subsTotal`/`subsDelta` UPDATE
   成 NULL，處理後先跑
   `npx prisma migrate resolve --rolled-back 20261227020000_dead_fields_phase2`
   清掉失敗紀錄（否則 P3009 擋住），再重跑（guarded）。
4. 離峰套用：照「部署限制」順序，先用含新 migration 的
   映像一次性容器 `migrate deploy`，再部署新碼。日期轉型
   整表重寫/鎖表，盤點耗時先估算持鎖時間。套用到換版之間
   的空窗 phase 1 版仍在服務：其刪帳交易與實況主匯出 raw
   路徑會因死表已刪而失敗，空窗壓到最短、避開刪帳/匯出
   高峰。
5. 套用後確認：約束查詢（數值範圍節第 3 步）共 64 個；
   `channel_daily_stats` 表與死欄不存在；五個日欄位型別
   為 `date`（`information_schema.columns` 查 data_type）。
6. 復原：刪欄/刪表不可逆，靠套用前備份還原。rollback 只
   換映像救不了 schema，且 phase 1 版的匯出/刪帳 raw 路徑
   在刪表後會失效——套用後不可 rollback 回 phase 1 以前，
   出問題往前修或以備份還原整庫。

## guard 不可假設 schema（20261227010000）

`20261226120000` 的 guard 寫死 `table_schema = 'public'`，非 public
schema 重放（整合測試隔離 schema、或非 public 部署）會靜默跳過
`messageText` DEFAULT，flush INSERT 整批失敗；另兩支 FK guard 只比
`pg_constraint.conname`，同名約束在其他 schema 存在時也會靜默跳過
本 schema 的 FK。`20261227010000_fix_message_text_default_and_fk_guards`
以無 guard 的 `SET DEFAULT`（冪等、找不到就大聲失敗）與 `conrelid`
限定檢查補齊，正式環境等同 no-op，排在 `20261226120000` 之後套用。
之後寫 migration guard：不可寫死 `'public'`，查約束必須以
`conrelid` 限定本表；能冪等直寫的就不要 guard。防回歸測試：
`backend/src/types/__tests__/migration-schema-replay.pg.test.ts`
（第一個 schema 還在時重放第二個，斷言 FK 齊全且 phase 2
死欄/死表已刪、日欄位為 date）。

## migration 分段套用順序（三段加 stage4，2026-12-30 已全部完成）

清單（依序，`prisma migrate deploy` 會照時間戳順序套用，
不要逐支手動跑 SQL；11 支已全套，沒有待套）：

1. `20261225010000_drop_redundant_indexes`
2. `20261225110000_drop_unused_indexes_add_clips_composite`
3. `20261225120000_add_refresh_token_families`
4. `20261225180000_add_watch_time_recalc_queue`
5. `20261226020000_add_db_value_check_constraints`（9 個 CHECK）
6. `20261226030000_add_numeric_range_check_constraints`（61 個 CHECK）
7. `20261226120000_aeq_dead_fields_phase1`
8. `20261227010000_fix_message_text_default_and_fk_guards`
9. `20261227020000_dead_fields_phase2`（第二段，刪欄、刪表、
   日期轉型，不可逆）
10. `20261227030000_watch_time_measured_estimated_split`（第三段，
    觀看時數拆欄，見「觀看時數拆欄」節）
11. `20261228193000_collection_resume_bounds`（stage4 單獨補套，
    暫停/每日開關恢復界線兩欄，見「恢復界線」節；不在第三段
    固定 SHA `80145f84` 內）

### 現況（先讀，不要照舊版文件做）

- **11 支已全套、目前沒有待套 migration，四段都不要重跑。**
  前 10 支於 2026-12-29 分三段套用，第 11 支恢復界線於
  2026-12-30 以 stage4 補套並部署 `b150d9c2`（約束共 66 個）。
  本節其餘內容是當時的流程，保留供稽核、日後新增需分段的
  migration 時比照。
- 重跑的後果：共通步驟的「預檢」靠待套 migration 讓入口
  中止。沒有待套時入口不會中止，送出的 tar 直接建置上線、
  跳過 CI；入口每次都先把執行中映像標成
  `twitch-backend:previous`，照流程再送一次 tar，`previous`
  就變成剛上線的版本本身，沒有上一版映像可回滾。
- 平常部署走 CI（push main、needs 全綠後 `deploy-backend`
  自動部署），不走本節；CI 紅燈的緊急部署見
  `deploy/vps/README.md`「手動重新部署」。
- 日後新增 migration：不需分段者照上方「部署限制」套用；
  需分段者才比照本節，先在共通步驟的兩個 case 加上新段名
  （固定 SHA、`want`、`n`），不要沿用 stage1 到 stage4。
- 舊文件寫的
  分段分支、`git push origin <stage>:main` 已無法執行（非
  fast-forward 被拒），不要照做，也不需要再推任何分段分支。
- 部署中止時 log 印的單一指令掛 `~/twitch-release` 跑
  `migrate deploy`；該目錄內容是最後一次送進入入口的 tar
  （入口在檢查 migration 之前就換掉它，push 觸發的 CI 也會
  覆寫它），送入的版本含幾支就一次套幾支。待套清單需分段時
  **不要照 log 的指令套用**，改用專用目錄分批套用。
  入口腳本 log 文案已改為先警告再給指令，但 VPS 上已安裝的
  入口要人工重裝才會印新文案（見前置清單第 2 項）；重裝前
  看到舊指令一樣不要照做。
- 分段改靠「專用目錄只放該段的 prisma 目錄」控制套用範圍，
  中間段版本用手動 tar 部署對應 commit（入口照常做
  migration 檢查與健康檢查，失敗自動回滾）：

  | 段 | 套用 | 部署的 commit |
  | --- | --- | --- |
  | 第一段 | 前 8 支 | `19eafcc709070f652384e001ea5a39124792cd23`（含前 8 支、不含 phase 2 與拆欄） |
  | 第二段 | 第 9 支 phase 2 | `e9f1088c2c77218aa6456134891bd8737cc8990f`（含第 9 支、不含拆欄） |
  | 第三段 | 第 10 支拆欄 | origin/main `80145f84`（同時帶明確同意、OAuth scope 拆分、容器非 root、刪帳匿名化預設啟用；專用目錄與 tar 用同一個 SHA） |
  | stage4 | 第 11 支恢復界線 | `b150d9c2a1c4a99e6744f7ac344589ad73549885`（當時凍結後的 main，含第 11 支；專用目錄與 tar 用同一個 SHA） |

  第一段 commit 的樹有兩支測試檔過期（測試紅、非 runtime
  問題），第一、二段 commit 沒有單獨跑過完整 CI，第三段以
  `80145f84`、stage4 以 `b150d9c2` 的 GitHub Actions 結果
  為準；每段套用前先做
  目錄檢查（看到 OK）、確認真的有待套，再送該段 tar 做預檢，確認映像建得
  起來、env-schema 嚴格欄位合法、待套清單正確，再套
  migration。預檢不載入 `config/env.ts`，production 必填值
  與密鑰長度／佔位值等檢查要正式啟動才驗（詳見下方預檢
  步驟註解），預檢通過不代表密鑰合法。

### 前置清單（分段套用當時的執行項，標明時機）

各段時機都已過；仍待辦或待回報的項目以
`docs/technical/pending-decisions.md` 各節為準。

1. **備份先行（第一段前，缺一不可）**：依
   `deploy/vps/README.md`「DB 備份與還原」啟用每日備份並
   實際還原演練一次，手動備份放 `~/backups/` 根目錄並確認
   可讀。第一段部署後第一個台北 03:00 就會執行不可逆清除
   （cheer 身分保留 365 天、稽核 IP 保留 90 天、孤兒頻道
   清除，第一段版本已預設啟用），不是等到第三段才開始。
   備份未就緒時，先在 VPS `~/twitch/.env` 設齊四個變數再
   部署第一段（部署換版時容器重建才生效；已部署才補設要
   另外重建容器，且趕在 03:00 前）：
   `CHEER_IDENTITY_RETENTION_DAYS=36500`、
   `PRIVACY_AUDIT_IP_RETENTION_DAYS=36500`（不要寫 `0`，
   回滾舊版會起不來）、
   `ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS=false`、
   `ACCOUNT_DELETION_ANONYMIZE_CHANNELS=false`（匿名化第三段
   才生效，先設無妨，舊版不認得此變數會忽略）。備份就緒後
   移除這四行並重建容器，清除與匿名化才照預設啟用。
2. **入口腳本重裝（第一段前）**：比對 VPS
   `~/bin/twitch-deploy-entry` 的 sha256 與 repo
   `deploy/vps/deploy_entry.sh`，不一致就依 deploy README
   人工重裝（舊入口 log 會印一次套完的指令）。本次文件
   commit 本身在 `backend/` 內，push 後會觸發一次部署嘗試
   並被守衛中止；順序：push 文件 → 等該次 CI 中止 →
   重裝入口 → 分段期間凍結 main（不再 push，避免每次中止
   覆寫 `previous` 映像、也避免 stage4 SHA 漂移）→ 第一段。
3. **Vercel 與 token 核對（第一段前）**：確認 Vercel 正式站
   部署的 commit。若已是新前端配舊後端，這段期間走過一般
   登入的實況主與 bot 帳號，寬權限 token 可能已被縮減
   （收益／設定權限、bot 的 `chat:read`）；查聊天監聽是否
   還在運作（`/api/health` 的 `degraded` 與後端 log）。
   第一段後端上線時舊 refresh token 一律拒絕、全員需重新
   登入（先預告），而第一、二段後端沒有不降級保護：一般
   登入會刪掉並撤銷既有寬 token。所以第一、二段期間，
   bot 帳號只能用 `/api/auth/login?mode=bot`、實況主只能用
   `/api/auth/login?mode=streamer` 重新授權，之後不可再走
   一般登入；網址要手動貼到瀏覽器網址列，從 GitHub 或聊天
   軟體點連結屬跨站導航、會被降成 viewer 反而縮減 token。
   登入抽測不要用 bot 或實況主帳號走一般登入。替代方案：
   第一段前先把 Vercel 退回 scope 拆分前的部署（能否退回
   先確認），stage4 後端確認後再 promote main 最新版前端。
4. **CHECK 兩支唯讀盤點（第一段前）**：照上方兩節的盤點查詢
   跑完（拆欄兩欄在第 10 支套用前不存在，daily 那行用不含
   兩欄的版本），有非法既有值先由人決定清理，不要自動
   UPDATE。
5. **避開排程窗口（每段）**：不要與台北 01:45 備份、03:00
   清理重疊。第 1、2、3、4、7 支沒有 lock_timeout，等鎖沒有
   上限。第 1、2 支（DROP INDEX）與第 7 支（改訊息表
   `messageText` 的 DEFAULT）要取 ACCESS EXCLUSIVE 鎖，會排在
   pg_dump 與長交易後面，等待期間該表後續讀寫都跟著排隊；
   第 3、4 支的新表 FK 會鎖被參照的 viewers（第 4 支另含
   channels），不與 pg_dump 衝突，但要等進行中的寫入交易
   結束，等待期間擋住後續寫入。CHECK 兩支與第 8、9、10、11
   支等鎖 5 秒就失敗，第 10 支回填期間擋 daily 寫入（最長
   30 秒）；第 11 支加欄會鎖 `viewers` 與
   `viewer_privacy_consents`。
   第 9 支套完到換版之間的空窗，刪帳、匯出與孤兒頻道清除
   都會因死表已刪而失敗，空窗壓到最短。
6. **告警（第一段前）**：第一、二段版本 `ALERT_ENABLED`
   預設關閉，要告警先在 `.env` 明寫 `ALERT_ENABLED=true`
   並設 `ALERT_WEBHOOK_URL`（https，含 token 勿進版控／
   log）；外部 uptime 檢查打 `/api/health` 且要看
   `degraded` 內容，只看 200 不夠。未設 webhook 時告警
   只寫 log、沒有人收到。
7. **chown（第三段部署前，時機已過）**：第三段映像預設非
   root（uid 1000）且已部署。原清單：依
   `deploy/vps/README.md`「容器非 root」查掛載、
   `chown -R 1000:1000` 實際掛載點並以 `-u 1000` 試寫，
   部署後驗證 `id -u` 為 1000 並再 chown 一次處理空窗期
   檔案；是否已做待操作者回報（部署成功只證明啟動時可寫
   檢查通過）。未 chown 要等舊容器被換掉後才試寫失敗回滾（migration
   已套、健康檢查等待期停機）。
8. **同意模式核對（第三段部署前）**：第三段起明確同意為
   預設。先唯讀查影響人數（查詢見
   `docs/technical/pending-decisions.md` 同意模式節），並
   `grep -n CONSENT_MODE ~/twitch/.env` 確認沒設 `login`
   （有設會維持舊行為）。
9. **exchange 密鑰（不擋分段，勿在分段窗口翻開關）**：
   `EXCHANGE_CLIENT_IP_SECRET` 先在 VPS 與 Vercel 設同值、
   重新部署前端、登入一次確認後端 log 驗簽生效，最後才在
   VPS 開 `EXCHANGE_CLIENT_IP_SECRET_REQUIRED=true` 並重建
   容器；順序詳見 deploy README 部署前檢查清單。
10. **CSP 標頭（第三段後，已驗過）**：正式站回應只有
    一份 `Content-Security-Policy` 且為 nonce 版。

### 每段共通步驟

**目前沒有待套 migration，不要執行本節**（後果見上方現況）。
下方 `NAME` 刻意留空，誤貼會停住、不會送出 tar；case 內的
stage1 到 stage4 已完成，只供稽核。日後有新段時，只改 `NAME`
一個值，`SHA` 由 `NAME` 推出，
不要分開手填：填錯段時預檢的 tar 沒有待套 migration，入口
不會中止、會直接把舊版部署上線。順序不可顛倒：本機準備 →
VPS 目錄檢查看到 OK → VPS 看待套清單（沒有待套就停）→ VPS
留映像標籤 → 本機預檢 → 套用 → 部署。本機指令先設 `VPS_HOST` 為實際
主機（不要留佔位字面，shell 會把 `<...>` 當重導向）；
整段貼上前先停在檢查輸出核對，不要連同套用指令一起貼。

```sh
# 本機：只改 NAME 與 VPS_HOST；NAME 填新段名，不要填已完成的
# stage1 到 stage4
NAME=
VPS_HOST=在此填VPS主機
(
  set -eu
  case "$NAME" in
    stage1) SHA=19eafcc709070f652384e001ea5a39124792cd23 ;;
    stage2) SHA=e9f1088c2c77218aa6456134891bd8737cc8990f ;;
    stage3) SHA=80145f847365284021f5f5b5cd4a0df2f61f598a ;;
    stage4) SHA=b150d9c2a1c4a99e6744f7ac344589ad73549885 ;;
    *) echo "STOP NAME=$NAME"; exit 1 ;;
  esac
  # 目錄檢查 n 不符會 STOP，不要改 n 硬套。
  wt="/tmp/twitch-$NAME"
  git worktree remove --force "$wt" 2>/dev/null || true
  git worktree add --detach "$wt" "$SHA"
  sh "$wt/deploy/vps/release_tar.sh" > "$wt.tar"
  test "$(tar -xOf "$wt.tar" REVISION)" = "$SHA"
  git archive -o "$wt-prisma.tar" "$SHA" backend/prisma
  ssh "ubuntu@${VPS_HOST:?}" "rm -rf ~/twitch-migrate-$NAME && mkdir -p ~/twitch-migrate-$NAME && tar -x -C ~/twitch-migrate-$NAME" < "$wt-prisma.tar"
  echo "READY $NAME $SHA"
)
```

看到 `READY` 才往下（專用目錄每次重建，不會殘留上一段的
migration；tar 的 `REVISION` 已驗等於本段 SHA）。

```sh
# VPS：目錄檢查，NAME 必須與本機準備那段相同
NAME=
(
  dir="$HOME/twitch-migrate-$NAME/backend/prisma/migrations"
  case "$NAME" in
    stage1) want=20261227010000_fix_message_text_default_and_fk_guards; n=24 ;;
    stage2) want=20261227020000_dead_fields_phase2; n=25 ;;
    stage3) want=20261227030000_watch_time_measured_estimated_split; n=26 ;;
    stage4) want=20261228193000_collection_resume_bounds; n=27 ;;
    *) want=''; n=0 ;;
  esac
  list=$(ls "$dir" | grep -E '^(0_init$|[0-9]{14}_)' || true)
  printf '%s\n' "$list" | tail -3
  if [ -n "$want" ] && [ -f "$dir/$want/migration.sql" ] &&
     [ "$(printf '%s\n' "$list" | tail -1)" = "$want" ] &&
     [ "$(printf '%s\n' "$list" | wc -l)" -eq "$n" ]; then
    echo "OK $NAME"
  else
    echo "STOP $NAME"
  fi
)
```

只有看到 `OK` 加本段段名才可往下；看到 STOP、
錯誤或沒輸出就不要 deploy，先調查（支數 `n` 含 `0_init`，
最後一支必須是本段的 `want`，多一支或少一支都會 STOP）。

```sh
# VPS：看待套清單——必須正好是本段要套的 migration（當時第一段
# 是前 8 支的尾段，已套幾支就少幾支；第二段只剩第 9 支、第三段
# 只剩第 10 支、stage4 只剩第 11 支）。
# 顯示 up to date 代表沒有待套：立刻停，不要往下送預檢 tar，
# 入口不會中止、會直接上線。
# 出現清單外的名字或順序不符就停下調查，不要 deploy。
# 有待套時 migrate status exit 1 屬正常，看輸出內容即可。
cd ~/twitch && docker compose run --rm --no-deps \
  -v "$HOME/twitch-migrate-${NAME:?}/backend/prisma:/src/backend/prisma:ro" \
  -w /src/backend twitch-backend npx prisma migrate status
```

```sh
# VPS：預檢前留映像標籤（已存在就不覆寫，避免重跑時標籤
# 指到新版；before-stage2 在 phase 2 套用後不能當安全退路，
# 第一段的匯出與刪帳路徑在刪表後已失效）
docker image inspect "twitch-backend:before-${NAME:?}" >/dev/null 2>&1 ||
  docker tag "$(docker inspect -f '{{.Image}}' twitch-backend)" "twitch-backend:before-${NAME:?}"
```

```sh
# 本機：預檢——送一次本段 tar（NAME 與 VPS_HOST 沿用準備
# 步驟那個 shell，換了 shell 先重設兩者）。預檢不是
# dry-run：預期被守衛中止（待套清單見 VPS ~/twitch-deploy.log），
# 但能確認映像建得起來、DATABASE_URL 可連、env-schema 嚴格
# 欄位合法、待套清單正是本段要套的；log 必須出現
# pending migrations: 清單才算通過，只有中止訊息也可能是
# env 嚴格欄位設錯。預檢只載入 db/prisma 與
# migration-guard，不載入 config/env.ts：production 必填值
# （FRONTEND_URL、TWITCH_CLIENT_ID/SECRET 等）與密鑰長度／
# 佔位值（APP_JWT_SECRET、VIEWER_TOKEN_ENCRYPTION_KEY 公開
# 範例值、EVENTSUB_SECRET、EXCHANGE_CLIENT_IP_SECRET）、
# 可寫目錄、cron 語法都要正式啟動才驗，套 migration 前先
# 自行核對 .env，不要把預檢通過當成 env 全合法。
# 若沒有中止、直接換版，立刻停下調查，不要套 migration。
ssh "ubuntu@${VPS_HOST:?}" 'sh ~/bin/twitch-deploy-entry' < "/tmp/twitch-${NAME:?}.tar"
```

確認目錄檢查 OK、待套清單正確、預檢如預期中止後，才執行
套用與部署：

```sh
# VPS：套用（一次性容器掛專用目錄；禁止用舊映像目錄或
# ~/twitch-release，前者誤報無待套用、後者一次套完該版全部）
cd ~/twitch && docker compose run --rm --no-deps \
  -v "$HOME/twitch-migrate-${NAME:?}/backend/prisma:/src/backend/prisma:ro" \
  -w /src/backend twitch-backend npx prisma migrate deploy
cd ~/twitch && docker compose run --rm --no-deps \
  -v "$HOME/twitch-migrate-${NAME:?}/backend/prisma:/src/backend/prisma:ro" \
  -w /src/backend twitch-backend npx prisma migrate status
# 預期 up to date（以專用目錄為準；stage4 後才是 11 支全套完）
```

```sh
# 本機：套完立刻部署本段 commit（手動 tar，入口照常檢查；
# 第三段當時只能手動 tar（workflow_dispatch 部署 main 最新版、含
# 未套的第 11 支會被守衛擋）；stage4 當時也優先手動 tar，因 CI 要等全部 job 綠、
# 與套完盡快換版衝突；重跑非 main 最新提交的舊 CI run 會被
# latest-main 守衛略過，不要用那招部署中間段）
ssh "ubuntu@${VPS_HOST:?}" 'sh ~/bin/twitch-deploy-entry' < "/tmp/twitch-${NAME:?}.tar"

# VPS：部署確認——REVISION 必須等於準備步驟 READY 印的 SHA，
# health 必須 200 且 degraded 為 false（只看 200 不夠）
cat ~/twitch/REVISION
curl -fsS http://127.0.0.1:8080/api/health
```

### 各段額外確認與觀察期

- **第一段後**：全員重新登入屬預期；bot 以 `mode=bot`、
  實況主以 `mode=streamer` 重新授權（手動貼網址，見前置
  第 3 項），確認聊天監聽恢復、`degraded: false`。觀察期
  至少涵蓋一次台北 03:00 排程（看 data-retention log
  筆數）、一次聊天寫入、一次開關台、一次匯出，都正常才
  進第二段。注意第一段起新登入的 token 密文帶 `v1:` 前綴，
  回滾舊版解不開、該批使用者需重新登入。
- **第二段前**：照上方「phase 2 門檻」全數滿足（唯讀盤點、
  歷史訂閱數經使用者確認捨棄、套用前備份可讀、離峰）。
  套用後確認約束共 64 個、死表死欄不存在、日欄位型別為
  `date`；套用後不可 rollback 回第一段以前（刪欄刪表
  不可逆，第一段的匯出／刪帳 raw 路徑在刪表後失效），
  出問題往前修或以備份還原整庫。
- **第三段（已部署）**：前置清單第 7、8 項（chown、同意模式）
  的部署前時機已過，是否已做待操作者回報；部署後確認
  `docker exec twitch-backend id -u` 為 `1000`，
  跑「觀看時數拆欄」節補修 UPDATE（兩句、同一交易），
  隔天看對帳 log「拆欄不一致列」應歸零，再離峰跑全量
  重算。bot 與實況主若 token 已被縮減，以 `mode=bot`／
  `mode=streamer` 重新授權恢復（第三段起有不降級保護，
  一般登入不再縮減寬 token）。首個 03:00 前再次確認備份
  就緒，或前置第 1 項的四個變數仍在（匿名化第三段起
  預設啟用、不可逆）。
- **stage4（已完成，不要重跑）**：第 11 支已於 2026-12-30
  補套並部署 `b150d9c2`，11 支全套完。套用當時的要求是
  凍結 main、手動備份並驗證可讀、確認入口腳本版本，目錄
  檢查 n=27、want 為
  `20261228193000_collection_resume_bounds`。第三段的
  `80145f84` 已預設明確同意但沒有界線程式，第三段到
  stage4 之間重新同意者，可能已補寫了同意前的心跳。

### 套後驗證

1. CHECK 約束逐名比對（不能只數總數：有非法值時只留
   WARNING、migration 仍算成功）：跑上方「CHECK 約束
   migration」第 3 步的查詢，逐名確認都在且 `convalidated`
   全為 true——第一段套後共 70 個、第二段 phase 2 後共
   64 個、第三段拆欄後共 66 個（含拆欄兩欄非負）；缺哪個
   照該節補建。
2. 部署新碼後：`~/twitch/REVISION` 為新版、
   `curl -fsS http://127.0.0.1:8080/api/health` 回 200 且
   `degraded: false`、登入抽測（全員重登屬預期；bot 與
   實況主帳號不要走一般登入，見前置清單第 3 項）、stage4
   後比對 Vercel 部署 commit 與 REVISION 一致（第三段
   REVISION 固定 `80145f84`，Vercel 跟 main 最新版，不一致
   屬預期）。
3. 套用與換版間隔要短：CHECK 已套、舊碼還在跑的窗口內，
   舊碼未夾負時長的關台寫入可能被 CHECK 擋下。
4. 第三段換版後跑「觀看時數拆欄」節補修 UPDATE（兩句、同一交易），隔天看
   對帳 log 的「拆欄不一致列」應歸零，再跑全量重算。

### 失敗復原

`migrate deploy` 停在第一支失敗：先看 PostgreSQL log 找
真正原因（等鎖逾時 55P03、掃描逾時 57014 常被 25P02 蓋掉），
只對失敗的那一支執行，掛失敗那段的專用目錄
（`~/twitch-migrate-stage1`、`stage2`、`stage3` 或 `stage4`，與上方
共通步驟建立的目錄相同）：

```sh
# VPS：NAME 填失敗那段的段名（11 支已全套，目前沒有要復原的段）
NAME=
FAILED=在此填失敗的migration名
cd ~/twitch && docker compose run --rm --no-deps \
  -v "$HOME/twitch-migrate-${NAME:?}/backend/prisma:/src/backend/prisma:ro" \
  -w /src/backend twitch-backend \
  npx prisma migrate resolve --rolled-back "${FAILED:?}"
```

修好原因後重跑 `migrate deploy`（區塊冪等）。回滾只換
映像、不倒回 schema；已套用的支數不會因部署回滾消失。

### phase 2 門檻（死欄/死表刪除與日期轉型）

phase 2 已於 2026-12-29 第二段套用（見上方分段流程）；
以下門檻是當時套用前須滿足的條件，保留供復原與稽核對照。
不要照部署 log 的單一指令套用。
套用前全數滿足才做：

1. phase 1（第 7、8 支）已套用且新碼上線穩定運行一段
   觀察期（舊碼不再寫死欄位，flush INSERT 等路徑已驗證）。
2. 上方「phase 2 前唯讀盤點」SQL 全跑完，結果由人確認
   （歷史訂閱數遷移或捨棄、死欄非空盤點、日期型別盤點）。
3. 套用前備份完成並驗可讀（刪欄/刪表不可逆，靠備份還原）。
4. 離峰執行；日期轉型整表重寫可能超過 statement timeout，
   先以盤點耗時估算。
5. 套用順序以時間戳為準：本支 `20261227020000` 排在拆欄
   `20261227030000`（第 10 支）之前，先套本支、部署確認後
   才套拆欄；不要為了先套拆欄改時間戳，否則正式環境與
   CI 空庫的套用順序不一致。

## 觀看時數拆欄（20261227030000）套用與補修

`20261227030000_watch_time_measured_estimated_split` 為
`viewer_channel_daily_stats` 新增 `measuredWatchSeconds` /
`estimatedWatchSeconds` 兩欄、回填（`extension` 歸 measured、
其餘歸 estimated，只升不降、不動 `updatedAt`）並加兩欄非負
CHECK（約束總數 64 → 66）。刻意不加
`watchSeconds = GREATEST(measured, estimated)` 等式 CHECK：
先套 migration 再換版、回滾只換映像，舊碼只寫 `watchSeconds`
會撞等式約束讓心跳被丟棄；等式 CHECK 留待新版穩定後後續
migration。

套用前唯讀盤點（估回填列數與持鎖時間）：

```sql
SELECT source, count(*) AS rows,
       count(*) FILTER (WHERE "watchSeconds" > 0) AS positive
FROM viewer_channel_daily_stats GROUP BY source;
```

套用後盡快換版。換版後跑一次補修（兩句、同一交易），清掉
套用與換版之間舊碼寫的不一致列（可重跑、不動 `updatedAt`；
對帳 job 的「拆欄不一致列」應歸零）。第一句處理舊碼把
`watchSeconds` 寫得比兩欄大；第二句處理舊碼下修
`watchSeconds`（如舊聊天重算下修、舊心跳取代推算列）：
非 extension 列的 estimated 跟著下修，watch 回到取較大。
先補修、再跑全量重算（重算只修正 lifetime/summary，不改 daily 兩欄）：

```sql
BEGIN;
LOCK TABLE viewer_channel_daily_stats IN SHARE ROW EXCLUSIVE MODE;
UPDATE viewer_channel_daily_stats
SET "measuredWatchSeconds" = CASE
      WHEN source = 'extension'
        THEN GREATEST("measuredWatchSeconds", "watchSeconds")
      ELSE "measuredWatchSeconds"
    END,
    "estimatedWatchSeconds" = CASE
      WHEN source <> 'extension'
        THEN GREATEST("estimatedWatchSeconds", "watchSeconds")
      ELSE "estimatedWatchSeconds"
    END
WHERE "watchSeconds" > GREATEST("measuredWatchSeconds", "estimatedWatchSeconds");
UPDATE viewer_channel_daily_stats
SET "measuredWatchSeconds" = CASE
      WHEN source = 'extension'
        THEN GREATEST("measuredWatchSeconds", "watchSeconds")
      ELSE "measuredWatchSeconds"
    END,
    "estimatedWatchSeconds" = CASE
      WHEN source <> 'extension'
        THEN "watchSeconds"
      ELSE "estimatedWatchSeconds"
    END,
    "watchSeconds" = CASE
      WHEN source <> 'extension'
        THEN GREATEST("measuredWatchSeconds", "watchSeconds")
      ELSE GREATEST("measuredWatchSeconds", "estimatedWatchSeconds")
    END
WHERE "watchSeconds" < GREATEST("measuredWatchSeconds", "estimatedWatchSeconds");
COMMIT;
```

回填交易 `statement_timeout` 30 秒；逾時大聲失敗，先
`npx prisma migrate resolve --rolled-back 20261227030000_watch_time_measured_estimated_split`
再挑離峰重跑 migrate deploy（加欄 IF NOT EXISTS、回填冪等、
約束區塊 DROP IF EXISTS 後重建）。反覆逾時表示 30 秒不夠：
用 psql 調高 `statement_timeout` 手動跑 migration.sql 三個
區塊，再 `resolve --applied` 同名。兩欄非負約束若因非法值
未建立，清理後以 psql 補跑 migration.sql 第三個區塊。

## 恢復界線（20261228193000）套用說明

`20261228193000_collection_resume_bounds` 新增
`viewers.collectionResumedAt` 與
`viewer_privacy_consents.dailyWatchTimeResumedAt` 兩欄（nullable、
無回填）：暫停→恢復、每日觀看時數關→開時蓋章。心跳 flush 以
`consentedAt` 與兩欄的較晚者為界（另加 10 秒時鐘邊際），整段
拒收起點早於界線的補寫區段，堵 token 過期期間本機暫存、恢復
或同意後才補寫的紀錄。聊天推算重算讀伺服器端訊息，分工不同：
三條界線逐段夾回推起點（每段取不晚於段首則加 10 秒容差的最晚
界線），不排除界線前的訊息，界線前已合法累積的時數保留、不因
恢復或重新同意被抹掉；只有每日界線另外排除界線前的訊息，且舊
推算只升不降（僅界線當日、取較大不相加，當日可能少算）。
null＝從未轉換或本支上線前已轉換，不設界線。本支不在第三段的
固定 SHA `80145f84` 內，已於 2026-12-30 以 stage4 單獨補套並
部署 `b150d9c2`（見「migration 分段套用順序（三段加 stage4）」）；
先套本支再部署新碼，舊碼不讀寫這兩欄，套用與換版之間無不
一致；加欄 IF NOT EXISTS 可重跑，失敗照一般流程
`migrate resolve --rolled-back` 後重跑。
