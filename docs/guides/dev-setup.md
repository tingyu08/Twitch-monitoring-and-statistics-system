> 文件現況：現行（2026-12-26 標示，第 6 輪審查 ADR）；與程式碼不符時以程式碼為準。

# 開發環境與啟動指南（Dev Setup）

> 第 6 輪審查 VL（DOC-2）改寫：舊版是動工前草稿（「預期結構」「三擇一」），
> 已依現行程式碼重寫。逐步指令以根目錄 `README.md`「快速開始」為準，
> 環境變數清單以 `backend/.env.example` 與 `backend/README-ENV-SETUP.md` 為準；
> 本文件只給地圖與最短路徑，避免兩處各寫一份而漂移。

## 1. 需求

- Node.js `^20.19.0 || >=22.12.0`（根目錄與 backend `package.json` 的 `engines`；CI 用 22）
- npm（monorepo workspaces：`backend`、`frontend`、`extension`，見根目錄 `package.json`）
- PostgreSQL（本機自行安裝或 Docker；CI 使用 17 版 service）
- Redis 選用：設 `REDIS_URL` 啟用 Redis 快取、BullMQ 佇列與 Socket.IO Redis
  adapter；未設時退回記憶體佇列與本機快取，本機開發可不裝
- Twitch 開發者帳號（OAuth 用，見 README「快速開始」）

## 2. 專案結構（現況）

```text
.
├── backend/    # Express 5 + TypeScript + Prisma 7（API、排程 jobs、Socket.IO）
├── frontend/   # Next.js 16 App Router + React 19
├── extension/  # Vite + React 19 瀏覽器擴充功能（觀看心跳）
├── deploy/vps/ # 後端 VPS 部署（Docker、deploy_entry.sh）
└── docs/       # adr/、epics/、planning/（歷史規劃）、guides/、technical/（含 api/openapi.yaml、data-model.md、scheduled-jobs.md）
```

## 3. 最短啟動路徑

```bash
npm install                 # 根目錄，workspaces 一次裝齊
cd backend && npx prisma generate   # 套件無 postinstall，漏了後端啟動失敗
```

1. 依 `backend/.env.example` 建立 `backend/.env`（必填/選填/調校分段都在範例檔）。
2. 資料庫初始化與 migration 指令見 README「快速開始」第 4 步
   （`npm --workspace backend run db:migrate` 等 scripts 見 `backend/package.json`）。
3. 啟動：根目錄 `npm run dev`（同時起 backend + frontend），或分開
   `npm run dev:backend`（http://localhost:4000）／`npm run dev:frontend`
   （http://localhost:3000）；extension 用 `npm run dev:extension`。
4. EventSub 本機測試需公開 callback，作法見 README「快速開始」第 6 步。

## 4. 測試與檢查

| 範圍      | 指令（在對應目錄或加 `--workspace`）                        |
| --------- | ----------------------------------------------------------- |
| 後端單元  | `npm --workspace backend test`（Jest；真 PG/Redis 整合測試需設 `TEST_POSTGRES_URL` / `TEST_REDIS_URL`，未設會靜默 skip，CI 有 service 並禁止 skip） |
| 前端單元  | `npm --workspace frontend test`（Jest）                     |
| E2E       | 先 `cd frontend && npx playwright install chromium`，再 `npm --workspace frontend run test:e2e:chrome`（`test:e2e` 跑三個 project，沒裝齊 firefox/webkit 會失敗） |
| extension | `npm --workspace extension test`（Vitest）                  |
| lint      | 各 workspace 的 `npm run lint`                              |
| 格式      | 根目錄 `npm run format` / `npm run format:check`（Prettier） |

CI 實際跑什麼以 `.github/workflows/ci.yml` 為準，見
[`ci-and-deployment-notes.md`](./ci-and-deployment-notes.md)。

## 5. 權威文件地圖

- 架構現況：`docs/technical/architecture/fullstack-architecture.md`、
  `front-end-architecture.md`
- API 合約：`docs/technical/api/openapi.yaml`（與路由一致性由
  `backend/src/__tests__/openapi-routes.test.ts` 守住；前端型別
  `frontend/src/lib/api/openapi-types.ts` 由它產生，改 schema 後跑
  `npm --workspace frontend run generate:api-types`）
- 部署與維運：`deploy/vps/README.md`（含回滾、還原、輪換、事故處理）
- 決策紀錄：`docs/adr/`（含待決策事項）；資料模型：`docs/technical/data-model.md`；
  排程總表：`docs/technical/scheduled-jobs.md`；變更紀錄：根目錄 `CHANGELOG.md`
- 歷史文件（不代表現況）：`docs/planning/`、`docs/epics/`，以及
  `docs/technical/front-end-spec.md`、`twitch-api-gap-analysis.md`、
  `design/` 兩份（各檔檔頭亦有標示）。
