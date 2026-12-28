# 輕量負載測試

工具是 `backend/scripts/perf-compare.ts`（輕量施壓/快照）與
`backend/scripts/load-baseline.ts`（一鍵實測基準，見下節）。前者
`load` 指令做逐 endpoint 併發施壓並以門檻判定通過與否；`capture`/`compare`
做改版前後快照對照。**這是本機輕量版**：單機、單程序、數百次請求，
用來抓明顯退化（p95 暴漲、錯誤率上升），不是大規模負載測試，
不能推論正式環境容量。

## 實測基準（perf:baseline）

`npm run perf:baseline` 一鍵完成：建 disposable 資料庫、重放全部
migrations、灌種子資料（預設 40 使用者 × 500 追蹤頻道、90 天
直播場次/metrics/daily）、以 production 設定起真 Express app
（與施壓端分屬不同程序），對 5 支業務 endpoint 施壓並輸出
冷/熱 p50/p95/p99、錯誤率與各輪 p95 中位數，結果 JSON 寫入
`backend/perf-metrics/`（gitignore）。

```bash
cd backend
# 有真 PostgreSQL 時（併發基準的正確做法）
PERF_BASELINE_DATABASE_URL=postgresql://postgres:test@127.0.0.1:5432/postgres \
  npm run perf:baseline -- --channels 500 --requests 100 --concurrency 10 --rounds 3

# 無 DB 時自動 fallback 到 pglite-server（傳遞相依）：單一底層
# 連線序列化，腳本強制併發 1 + DB_POOL_MAX=1，數字僅為單請求
# 延遲下限，不可當併發容量；未命名 prepared statement 在多連線
# 交錯下會互相覆蓋（26000），這是 PGlite 的限制不是後端 bug。
npm run perf:baseline -- --channels 500 --requests 100 --rounds 3
```

判讀要點：

- 冷 = 每位使用者首次請求（快取未熱，含 summary 查詢與清單
  組裝）；熱 = 其餘請求，多數命中記憶體快取。兩組分開看，
  不要混算。熱 p95 明顯高於 p50 時通常是快取 TTL 到期重算
  或背景 job 競爭，先看冷組與各輪範圍是否穩定。
- 多位使用者輪替 cookie 分散 per-viewer 限流桶。`/channels`
  與 `?live=true` 共用同一個每人 20 次/分鐘 limiter：預設
  規模（40 人、每 endpoint 每輪 100 請求）每人每輪每支至多
  3 次、兩支合計 6 次，3 輪共 18 次，即使 60 秒內跑完也在
  額度內。調大 requests 或 rounds、調小 users 前先算限流，
  429 會讓錯誤率非零、基準作廢（腳本此時 exit 1）。
- 種子規模可調 `--channels 50|500|2000` 看清單成本隨追蹤數
  成長；基準記錄須連同 commit、CPU、Node/PostgreSQL 版本、
  種子規模與 DB 種類（真 PG 或 PGlite）一起寫，缺一不可比。
- 絕對數字受本機 CPU、DB 是否同機、快取狀態影響，只用於
  同環境改版前後相對比較，不可推論正式環境容量或 SLA。
  併發容量基準須在真 PostgreSQL 上跑，CI 由獨立 workflow
  `.github/workflows/perf-baseline.yml` 執行（見下節），
  本機無真 PostgreSQL 時腳本退回 PGlite 併發 1，數字僅為
  延遲下限、不可當併發基準記錄。

### 真 PostgreSQL 併發基準（CI）

`perf-baseline.yml` 在 backend 相關路徑的 push main 與
pull request、每週排程與手動觸發時，於 postgres:17 service
上以預設規模（500 頻道、40 使用者、每 endpoint 每輪 100
請求、3 輪）跑併發 10 與併發 1 各一次（同一台 runner，
對照才看得出併發影響），帶 `--require-postgres` 擋連線
變數漏設時退回 PGlite 的假基準，並驗證兩份報告的
`database` 為 postgresql、併發各一份。報告 JSON 上傳為
artifact `perf-baseline-reports`（保留 30 天），數字同時
印在 workflow log。

門檻：錯誤率必須為 0（非零腳本 exit 1、workflow 紅燈）；
p50/p95/p99 與吞吐 rps 只記錄、不設門檻，CI runner 噪音
下設絕對門檻只會 flake，判讀以同 workflow 前後 run 的
相對變化為準。此 workflow 不進部署 needs，量測噪音不擋
部署；紅燈代表基準本身壞了（錯誤率非零或量錯對象），
不是效能退化的自動判定。首次 CI run 的真 PostgreSQL
數字出來後，把冷/熱 p50/p95、p95 中位數與 rps 連同
commit、runner CPU、Node/PostgreSQL 版本回填到下方
基準紀錄，與 PGlite 表分開列。

### 基準紀錄

2026-12-27（台北時間）本機 PGlite 實測，commit `496aae16`
（本批變更前 HEAD；腳本本身為本批新增，量測對象是該版後端
加本批 live 參數），Node v24.22.1、AMD EPYC 7D13（4 vCPU）、
PostgreSQL 17.5（PGlite）、40 使用者 × 500 頻道、每 endpoint
每輪 100 請求、併發 1、3 輪，錯誤率全 0：

| endpoint | 冷 p50/p95 (n=40) | 熱 p50/p95/p99 (n=260) | p95 中位數 [範圍] |
| --- | --- | --- | --- |
| `/api/viewer/channels` | 201.1/305.8ms | 10.3/89.8/115.4ms | 94.2ms [74.9, 100.6] |
| `/api/viewer/channels?live=true` | 4.2/66.1ms | 3.6/66.5/186.7ms | 66.7ms [63.8, 89.3] |
| `/api/streamer/me/summary?range=30d` | 8.7/75.8ms | 2.0/58.1/69.3ms | 63.0ms [54.5, 63.5] |
| `/api/streamer/me/time-series?range=30d&granularity=day` | 9.6/72.7ms | 2.2/63.0/68.8ms | 63.4ms [60.4, 68.1] |
| `/api/streamer/me/heatmap?range=30d` | 97.6/174.1ms | 19.2/85.8/101.6ms | 84.3ms [83.7, 86.7] |

注意：PGlite 單連線 + 同機施壓，絕對值偏高且熱 p95 含快取
到期重算；此表是「可重跑的量測方法 + 第一組對照數字」，
不是容量結論。改版後同環境重跑比相對變化，p95 中位數
退化超過範圍上限再追查。

## 怎麼跑（perf-compare 輕量施壓）

先在本機或測試環境以 `NODE_ENV=development` 起後端（預設埠 4000；
dev 限流較寬，見下方注意事項），再：

```bash
cd backend
# 預設打 4 支業務 endpoint（需登入 cookie），每支 50 次、併發 5
npm run perf:load -- --cookie "auth_token=<你的 session cookie>"

# 自訂規模與門檻
npm run perf:load -- --base-url http://localhost:4000 \
  --endpoints "/api/viewer/channels,/api/streamer/me/summary?range=30d" \
  --requests 100 --concurrency 10 \
  --max-p95-ms 1000 --max-error-rate 1 \
  --cookie "auth_token=..."

# 以上規模以 NODE_ENV=development 為前提：預設加自訂合計
# /channels 150 次（上限 200 次/分鐘）、共用額度 250 次（上限
# 1000 次/15 分鐘），可連著跑；整組重跑前等一分鐘，15 分鐘內
# 最多約 3 輪。非 development（含未設 NODE_ENV）不可照跑：
# /channels 上限 20 次/分鐘、其餘合計 100 次/15 分鐘，單次就
# 超過，等待只清掉先前用量、不擴大額度，須改小 --requests：
# - 只跑其中一個指令：15 以下。
# - 兩個連跑：/channels 會被打兩輪，各 8 以下（合計 16 次）。
# - 兩個都要 15：第一個跑完後等滿一分鐘再跑第二個；共用額度
#   合計 60 次，15 分鐘內只能跑一輪。
# 以上只替一個儀表板分頁的輪詢（每分鐘約 3 次）留餘裕，其餘
# 分頁先關掉，否則 429 讓錯誤率非零。

# 只驗證腳本本身（同程序 stub server，非真後端）
npm run perf:load -- --self-test
```

輸出每支 endpoint 一行：`PASS/FAIL 路徑 requests=… rps=… p50/p95/p99 errorRate=…`。
任一支超門檻 exit code 為 1，可接 CI 或改版前後手動比對。
參數也可用環境變數：`PERF_BASE_URL`、`PERF_ENDPOINTS`、`PERF_REQUESTS`、
`PERF_CONCURRENCY`、`PERF_COOKIE`、`PERF_MAX_P95_MS`、`PERF_MAX_ERROR_RATE`。

改版前後對照延遲與 DB 表成長（後端指標需 admin 帳號的 cookie，
否則只顯示 unavailable）。`capture` 用與 `load` 相同的預設
endpoint 與每支 50 次（另加 1 次 admin 指標查詢），同樣以
development 額度為前提；非 development 或連跑 before/after
前先核對限流窗口，429 的延遲會照樣計入快照、污染對照：

```bash
npm run perf:capture -- --label before --cookie "auth_token=..."
# 改版、重啟後端後
npm run perf:capture -- --label after --cookie "auth_token=..."
npm run perf:compare -- --before perf-metrics/before-<ts>.json --after perf-metrics/after-<ts>.json
```

## 門檻怎麼定

- `--max-p95-ms` 預設 1000：與 admin performance health 的 p95 健康線一致。
  本機冷啟動、快取未熱時第一輪常偏高，先跑一輪暖機再判讀。
- `--max-error-rate` 預設 1（%）：非 2xx/3xx（含連線失敗）佔比。
  出現 429 通常是撞到 rate limit（見下），不是後端錯誤；先降
  requests，並等窗口重置（`/channels` 1 分鐘、共用額度最長
  15 分鐘）再重跑。
- 判讀以「同機器、同資料量、改版前後」相對變化為主；絕對數字受本機
  CPU、DB 是否同機、快取狀態影響，不要拿來當正式環境 SLA。

## 注意事項

- **不要對正式環境跑。** 預設 endpoint 是需登入的業務查詢，會打真 DB。
- Rate limit：共用 `apiLimiter` 每個登入 session（匿名按 IP）
  合計 prod 100 次/15 分鐘、dev（`NODE_ENV=development`）
  1000 次/15 分鐘，未設 NODE_ENV 時是 100 次；額度跨 endpoint
  累計，各 endpoint 的 `--requests` 要加總計算（非 dev 時
  預設走共用額度的 3 支 × 50 次就超過 100）。例外：`/api/viewer/channels`
  不走共用額度，另限 20 次/分鐘（dev 200 次）；`/api/health`
  與 `/api/health/ping` 不限流（`/health/detailed` 等照算），
  但 health 有快取、`/` 不碰 DB，壓這幾支不代表後端負載，
  只適合驗證腳本（`--self-test` 同理）。其餘跳過共用額度的
  路徑見 `backend/src/utils/rate-limit-store.ts` 的
  `shouldSkipApiRateLimit`（有的另有專屬 limiter、EventSub
  靠 HMAC 驗簽）。本機壓測請用 development 起後端，或把
  `--requests` 加總控制在額度內。
- 後端指標面：`GET /api/admin/performance/stats`（admin）回視窗
  p50/p95/p99、錯誤率與 cumulative 彙總；視窗大小由
  `PERF_METRICS_HISTORY_SIZE` 設定（預設 1000）。壓測前後各看一次，
  或用 `capture` 快照一起記錄。
- CI 另有真 App + PostgreSQL 的併發測試
  （`backend/src/__tests__/integration/http-db.pg.test.ts`）：
  登入後併發打需登入的 DB endpoint，斷言零 5xx 與寬鬆延遲門檻，
  抓的是正確性退化，不是容量。
