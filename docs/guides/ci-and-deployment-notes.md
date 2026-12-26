> 文件現況：現行（2026-12-27 更新）；與程式碼不符時以程式碼為準。

# CI 與部署備忘（CI & Deployment Notes）

> 本文件只做索引與原則，細節以 `.github/workflows/` 與
> `deploy/vps/README.md` 為準，不在此複製步驟。

## 1. CI 現況（`.github/workflows/ci.yml`）

push `main` 與 pull request 觸發，另有 `workflow_dispatch` 手動重部署。
主要 job：

| Job              | 內容                                                                 |
| ---------------- | -------------------------------------------------------------------- |
| `format`         | Prettier 格式檢查 + 註解票號守衛（`scripts/check-comment-tickets.mjs` 及其測試）+ workflow 釘版守衛（uses 釘 SHA、image 釘 digest、playwright 套件與 image 同版；獨立 job，不擋 deploy 的 needs） |
| `audit`          | production 相依漏洞掃描（high 以上未豁免變紅；deploy 的 needs）       |
| `backend`        | 空 PostgreSQL 驗證全部 migration 可套用、型別檢查（含測試）、lint（type-aware，floating/misused-promises 為 error；complexity/行數與 type-aware 豁免清單皆已清空，不得新增豁免）、Jest（含真 PostgreSQL/Redis service 整合測試）、覆蓋率（門檻寫在 ci.yml 的 Test 步驟，ratchet 只升不降）；CI 有任何 skipped/todo test 就變紅（防整合測試靜默 skip） |
| `frontend`       | 型別檢查（含 e2e）、OpenAPI 型別 drift 檢查、lint（整個 frontend、warning 0、src/e2e type-aware、complexity/行數門檻同 backend 數值，eslint.config.mjs 凍結上限表已清空、不得新增列放寬）、Jest + 覆蓋率（門檻在 `frontend/jest.config.mjs`，ratchet 只升不降；同樣不准 skip）、next build、bundle 預算檢查；deploy 的 needs，紅燈擋後端部署 |
| `e2e`            | Playwright 阻擋 spec（chromium、正式建置 E2E_PROD=1；跑 e2e/ 全部含 cross-browser。各 spec 只 mock 自己斷言的端點，CI 後端 origin 為 localhost:4000 無後端在聽，未 mock 的請求會失敗；security-headers 不 mock，直接驗回應標頭。firefox/webkit 由 e2e-nightly.yml 每日全跑。詳見 `frontend/e2e/README.md`） |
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
另有四個獨立 workflow（不併入 ci.yml，避免排程 run 干擾部署
基準查詢）：`.github/workflows/audit.yml` 每週一 03:17 UTC 跑相依
套件漏洞掃描（與 ci.yml 的 `audit` job 同一支腳本；例外走
`.github/audit-allowlist.json` 有期限豁免）；`.github/workflows/pin-check.yml`
每月 1 日 03:23 UTC 比對全部 workflow 釘住的 image digest 與 registry
現行值，漂移就變紅並印出應改成的值（更新方式見 ci.yml 檔頭）；
`.github/workflows/e2e-nightly.yml` 每日 19:17 UTC 以正式建置跑
firefox/webkit 全部 mocked spec（e2e 相關路徑變更時 push/PR 也跑）；
`.github/workflows/quality-extras.yml` 跑視覺回歸與 mutation
testing（push main 且相關路徑變更時 visual 與 mutation 都跑，排程只跑 mutation，
無 PR 觸發、不擋 deploy）。注意：`frontend/visual` 目前沒有已提交的
baseline，設定 `updateSnapshots: none` 禁止 CI 自動產生，visual job
在 baseline 經 workflow_dispatch 產生、人工確認並提交前會紅燈。
Node 版本跟執行目標走：backend job 讀 Dockerfile 精確版，擋部署的
frontend/e2e/e2e-fullstack 與 format/audit 用 runner toolcache 的
22.x（不加 check-latest，新版 Node 不擋部署），不擋部署的 extension
與 e2e-nightly 用 22+check-latest 提早暴露新版。確切步驟與 service 設定一律看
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
