# CI 與部署備忘（CI & Deployment Notes）

> 第 6 輪審查 VL（DOC-2）改寫：舊版是「最小可行 CI 建議」草稿，已依現行
> `.github/workflows/ci.yml` 與 `deploy/vps/` 重寫。本文件只做索引與原則，
> 細節以 workflow 與 `deploy/vps/README.md` 為準，不在此複製步驟。

## 1. CI 現況（`.github/workflows/ci.yml`）

push `main` 與 pull request 觸發，另有 `workflow_dispatch` 手動重部署。
主要 job：

| Job              | 內容                                                                 |
| ---------------- | -------------------------------------------------------------------- |
| `format`         | Prettier 格式檢查（獨立 job，不擋 deploy 的 needs）                  |
| `backend`        | 型別檢查、lint、Jest（含真 PostgreSQL service 的 pg 測試）、覆蓋率 |
| `frontend`       | 型別檢查、lint、Jest、Playwright e2e（阻擋與非阻擋分組見 workflow） |
| `extension`      | 型別檢查、lint、Vitest                                               |
| `deploy-scripts` | 部署守衛 shell 測試（latest-main、deploy_entry）                     |
| `deploy-backend` | 僅 `main` 的 push / 手動觸發；前置 job 全綠才部署後端到 VPS          |

另有 `.github/workflows/audit.yml` 跑相依套件漏洞掃描。確切步驟、Node 版本
（22）與 service 設定一律看 workflow 本身，不要依本文件推測。

## 2. 部署現況

- 前端：Vercel（網址見根目錄 `README.md`）。
- 後端 + PostgreSQL：同一台 VPS，Docker 運行；部署入口
  `deploy/vps/deploy_entry.sh` 需人工安裝到 VPS，CI 不會自動更新入口，
  版本比對與重裝步驟見 `deploy/vps/README.md`。
- Migration：部署流程**不會**自動跑 migration；有未套用的 migration 時
  入口會中止部署，須先依 `deploy/vps/README.md` 人工套用再部署。

## 3. 原則（仍有效）

1. 先套 migration、再部署後端、最後前端；後端需相容舊版前端。
2. Destructive migration 前先備份；repo 內無自動備份排程／腳本，
   VPS 現行備份機制待確認（見 README 與 `PROJECT-STATUS.md`），
   不要假設已有備份。
3. 回滾：前端用 Vercel 版控；後端切回上一版映像；資料層不可逆變更
   靠備份還原。實際操作步驟以 `deploy/vps/README.md` 為準。
