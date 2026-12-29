> 文件現況：現行（2026-12-27 更新）；與程式碼不符時以程式碼為準。

# CI 與部署備忘（CI & Deployment Notes）

> 本文件只做索引與原則，細節以 `.github/workflows/` 與
> `deploy/vps/README.md` 為準，不在此複製步驟。

## 1. CI 現況（`.github/workflows/ci.yml`）

push `main` 與 pull request 觸發，另有 `workflow_dispatch` 手動重部署。
主要 job：

| Job              | 內容                                                                 |
| ---------------- | -------------------------------------------------------------------- |
| `format`         | Prettier 格式檢查 + 註解票號守衛（`scripts/check-comment-tickets.mjs` 及其測試）+ 資料匯出檔守衛（`backend/exports/` 或匯出檔名進版控就紅；偵測不是預防，清除程序見 `export-zip-history-purge.md`）+ workflow 釘版守衛（uses 釘 SHA、image 釘 digest、playwright 套件與 image 同版；獨立 job，不擋 deploy 的 needs） |
| `audit`          | production 相依漏洞掃描（high 以上未豁免變紅；deploy 的 needs）       |
| `backend`        | 空 PostgreSQL 驗證全部 migration 可套用、型別檢查（含測試）、lint（type-aware，floating/misused-promises 與 no-unsafe-* 五條為 error；complexity/行數與 floating/misused 豁免已清空；既有測試檔的 no-unsafe-* 凍結清單見 `backend/eslint.config.mjs`，只減不增，正式碼與新測試檔不豁免，不得新增豁免）、Jest（含真 PostgreSQL/Redis service 整合測試）、覆蓋率（門檻寫在 ci.yml 的 Test 步驟，ratchet 只升不降）；CI 有任何 skipped/todo test 就變紅（防整合測試靜默 skip） |
| `frontend`       | 型別檢查（含 e2e）、OpenAPI 型別 drift 檢查、lint（整個 frontend、warning 0、src/e2e type-aware、complexity/行數門檻同 backend 數值，eslint.config.mjs 凍結上限表已清空、不得新增列放寬）、Jest + 覆蓋率（門檻在 `frontend/jest.config.mjs`，ratchet 只升不降；同樣不准 skip）、next build、bundle 預算檢查；deploy 的 needs，紅燈擋後端部署 |
| `e2e`            | Playwright 阻擋 spec（chromium、正式建置 E2E_PROD=1；跑 e2e/ 全部含 cross-browser。各 spec 只 mock 自己斷言的端點，CI 後端 origin 為 localhost:4000 無後端在聽，未 mock 的請求會失敗；security-headers 多數直接驗回應標頭不 mock，兩個瀏覽器測試攔截 `/api/auth/me` 回 401 mock（其一另攔截 `/en` 導覽注入 inline script 探針）。firefox/webkit 由 e2e-nightly.yml 每日全跑。詳見 `frontend/e2e/README.md`） |
| `e2e-fullstack`  | 全端 Playwright（真 backend production 模式 + PostgreSQL/Redis service + seed + frontend 正式建置，完全不 mock；deploy 的 needs） |
| `extension`      | 型別檢查、lint（含 complexity/行數門檻 error，同 backend 數值）、Vitest + 覆蓋率（門檻在 `extension/vitest.config.ts`，ratchet 只升不降）、build |
| `deploy-scripts` | 部署守衛 shell 測試（latest-main、deploy_entry、部署決策、release tar、備份腳本） |
| `docker-build`   | 用與 Deploy 相同的 release tar 建置映像（不推送）並跑映像 smoke test；deploy 的 needs |
| `deploy-key-scope-check` | 僅 `main` 的 push / 手動觸發；`VPS_DEPLOY_KEY` 若仍是 repo/organization secret 就警告（不擋 deploy） |
| `deploy-backend` | 僅 `main` 的 push / 手動觸發；needs（backend、deploy-scripts、audit、docker-build、frontend、e2e、e2e-fullstack）全綠才部署後端到 VPS；綁 `vps-production` environment |

`frontend` 的 OpenAPI drift 檢查：重跑
`npm --workspace frontend run generate:api-types` 後與版控的
`frontend/src/lib/api/openapi-types.ts` 比對，`openapi.yaml` 改了沒重產或
手改產生檔都會變紅；修法是本機重產並提交產物，不要手改產生檔。
另有五個獨立 workflow（不併入 ci.yml，避免排程 run 干擾部署
基準查詢）：`.github/workflows/audit.yml` 每週一 03:17 UTC 跑相依
套件漏洞掃描（與 ci.yml 的 `audit` job 同一支腳本；例外走
`.github/audit-allowlist.json` 有期限豁免）；`.github/workflows/pin-check.yml`
每月 1 日 03:23 UTC 比對全部 workflow 釘住的 image digest 與 registry
現行值，漂移就變紅並印出應改成的值（更新方式見 ci.yml 檔頭）；
`.github/workflows/e2e-nightly.yml` 每日 19:17 UTC 以正式建置跑
firefox/webkit 全部 mocked spec（e2e 相關路徑變更時 push/PR 也跑）；
`.github/workflows/quality-extras.yml` 跑視覺回歸與 mutation
testing（push main 且相關路徑變更時 visual 與 mutation 都跑，排程只跑 mutation，
無 PR 觸發、不擋 deploy）；`.github/workflows/perf-baseline.yml`
在 postgres:17 service 上跑真 PostgreSQL 併發基準（併發 10 與 1
各一次，backend 相關路徑 push main/PR、每週排程與手動觸發，
錯誤率非零或報告不是真 PostgreSQL 才紅，p95 只記錄不設門檻、
不擋 deploy，判讀見 `docs/guides/load-testing.md`）。`frontend/visual` 的 baseline 已提交
且為現行首頁（觀眾/實況主兩顆登入鈕；2026-12-27 本機 Linux
隔離副本以 Playwright 1.66.1、與 CI 同版，Turbopack 正式建置
重產並人工看圖確認，spec 會等中文字型切片 loaded 才截圖，
重產後以 `updateSnapshots: none` 重跑正/負案例皆綠）。先前
提交的 baseline 拍的是改版前單顆登入鈕的舊首頁，CI 首次比對
必紅，紅因是首頁內容已改、不是字型環境。新 baseline 已在
main，CI 容器比對結果以 GitHub Actions 為準、仍待確認：
本機系統字型與 CI 容器備援字型不同，若比對因字型環境紅燈，
照下方 dispatch 程序以 CI 容器重產 baseline，不要在本機
反覆洗圖；重產的 baseline 提交會觸發部署嘗試，分段部署
凍結期間不要提交：先開放一次 push 帶上第 11 支與待整合
批次，立刻再凍結，等 stage4 部署確認後才解除；baseline
要嘛併入該次 push、要嘛等 stage4 之後再提交。前三段已於
2026-12-29 套用、`80145f84` 已部署，第一、二段只手動 tar
部署、不跑 CI，visual baseline 以 main 現行首頁為準。
設定 `updateSnapshots: none` 禁止 CI 自動洗基準；門檻
`maxDiffPixelRatio` 0.01 在 1280x720 約 9216 像素，更小的文字
回歸可能仍在門檻內，CI 基準穩定後再收緊。
baseline 更新程序（以 CI 容器結果為準，dispatch 會一併跑
mutation job；`--ref` 必須指向含目標首頁的分支，現行首頁
已在 main、重產現行 baseline 用 `--ref main`，首頁改版
尚未進 main 時才指向該改版分支）：

```sh
gh workflow run quality-extras.yml --ref <含目標首頁的分支> -f update_snapshots=true
gh run list --workflow quality-extras.yml --event workflow_dispatch --limit 1
d=$(mktemp -d); gh run download <run-id> -n visual-baselines -D "$d"
find "$d" -name '*.png'   # 人工看圖後覆蓋 frontend/visual/ 下同名檔並提交
```

本機重產僅限與 CI 同版 Playwright、字型就緒後截圖並人工看圖；
不要把本機洗基準當常態。
Node 版本跟執行目標走：backend job 讀 Dockerfile 精確版，擋部署的
frontend/e2e/e2e-fullstack 與 format/audit 用 runner toolcache 的
22.x（不加 check-latest，新版 Node 不擋部署），不擋部署的 extension、
e2e-nightly 與 quality-extras 用 22+check-latest 提早暴露新版。確切步驟與 service 設定一律看
workflow 本身，不要依本文件推測。

## 2. 部署現況

- 前端：Vercel（網址見根目錄 `README.md`）。
- 後端 + PostgreSQL：同一台 VPS，Docker 運行；部署入口
  `deploy/vps/deploy_entry.sh` 需人工安裝到 VPS，CI 不會自動更新入口，
  版本比對與重裝步驟見 `deploy/vps/README.md`。
- Migration：部署流程**不會**自動跑 migration；有未套用的 migration 時
  入口會中止部署，須先依 `deploy/vps/README.md` 人工套用再部署。

## 3. 原則（仍有效）

1. 先套 migration、再部署後端、最後前端；後端需相容舊版前端。
2. Destructive migration 前先備份；repo 已備每日備份腳本
   （`deploy/vps/backup.sh`），但 VPS 是否啟用與演練待確認
   （見 README 與 `PROJECT-STATUS.md`），不要假設已有備份。
3. 回滾：前端用 Vercel 版控；後端切回上一版映像；資料層不可逆變更
   靠備份還原。注意新版 token 密文格式與舊版不相容，回滾後需重新登入
   （見 `deploy/vps/README.md` 部署前檢查清單）。人工回滾、DB 備份
   還原、金鑰輪換與事故處理的可執行步驟都在 `deploy/vps/README.md`
   對應章節，本文件不複製。
