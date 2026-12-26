# 輕量負載測試

AEJ（rescore-2 #9）新增。工具是既有的 `backend/scripts/perf-compare.ts`，
`load` 指令做逐 endpoint 併發施壓並以門檻判定通過與否；`capture`/`compare`
做改版前後快照對照。**這是本機輕量版**：單機、單程序、數百次請求，
用來抓明顯退化（p95 暴漲、錯誤率上升），不是大規模負載測試，
不能推論正式環境容量。

## 怎麼跑

先在本機或測試環境起後端（預設埠 4000），再：

```bash
cd backend
# 預設打 4 支業務 endpoint（需登入 cookie），每支 50 次、併發 5
npm run perf:load -- --cookie "auth_token=<你的 session cookie>"

# 自訂規模與門檻
npm run perf:load -- --base-url http://localhost:4000 \
  --endpoints /api/viewer/channels,/api/streamer/me/summary?range=30d \
  --requests 200 --concurrency 10 \
  --max-p95-ms 1000 --max-error-rate 1 \
  --cookie "auth_token=..."

# 只驗證腳本本身（同程序 stub server，非真後端）
npm run perf:load -- --self-test
```

輸出每支 endpoint 一行：`PASS/FAIL 路徑 requests=… rps=… p50/p95/p99 errorRate=…`。
任一支超門檻 exit code 為 1，可接 CI 或改版前後手動比對。
參數也可用環境變數：`PERF_BASE_URL`、`PERF_ENDPOINTS`、`PERF_REQUESTS`、
`PERF_CONCURRENCY`、`PERF_COOKIE`、`PERF_MAX_P95_MS`、`PERF_MAX_ERROR_RATE`。

改版前後對照延遲與 DB 表成長：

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
  出現 429 通常是撞到 rate limit（見下），不是後端錯誤，先降 requests 再重跑。
- 判讀以「同機器、同資料量、改版前後」相對變化為主；絕對數字受本機
  CPU、DB 是否同機、快取狀態影響，不要拿來當正式環境 SLA。

## 注意事項

- **不要對正式環境跑。** 預設 endpoint 是需登入的業務查詢，會打真 DB。
- Rate limit：`/api/*` 非 health 路徑 prod 100 次/15 分鐘、dev
  （`NODE_ENV=development`）1000 次/15 分鐘；未設 NODE_ENV 時是 100 次。
  本機壓測請用 development 起後端，或把 `--requests` 控制在額度內。
  `/api/health` 與 `/` 跳過限流，但前者有快取、後者不碰 DB，
  壓這兩支不代表後端負載，只適合驗證腳本（`--self-test` 同理）。
- 後端指標面：`GET /api/admin/performance/stats`（admin）回視窗
  p50/p95/p99、錯誤率與 cumulative 彙總；視窗大小由
  `PERF_METRICS_HISTORY_SIZE` 設定（預設 1000）。壓測前後各看一次，
  或用 `capture` 快照一起記錄。
- CI 另有真 App + PostgreSQL 的併發測試
  （`backend/src/__tests__/integration/http-db.pg.test.ts`）：
  登入後併發打需登入的 DB endpoint，斷言零 5xx 與寬鬆延遲門檻，
  抓的是正確性退化，不是容量。
