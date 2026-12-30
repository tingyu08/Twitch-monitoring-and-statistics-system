# 🎮 Twitch Analytics - 直播數據分析平台

一個功能完整的全端 Web 應用程式，為 **實況主** 和 **觀眾**
提供深度的 Twitch 直播數據分析與個人統計追蹤。

![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=flat-square&logo=typescript&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js_16-000000?style=flat-square&logo=next.js&logoColor=white)
![React](https://img.shields.io/badge/React_19-20232A?style=flat-square&logo=react&logoColor=61DAFB)
![Node.js](https://img.shields.io/badge/Node.js-43853D?style=flat-square&logo=node.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-404D59?style=flat-square&logo=express&logoColor=white)
![Prisma](https://img.shields.io/badge/Prisma-2D3748?style=flat-square&logo=prisma&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square&logo=postgresql&logoColor=white)
![Playwright](https://img.shields.io/badge/Playwright-45ba4b?style=flat-square&logo=playwright&logoColor=white)
![Tests](https://img.shields.io/badge/Tests-CI-brightgreen?style=flat-square)
![Status](https://img.shields.io/badge/Status-Production-success?style=flat-square)

---

## 🌐 線上 Demo

| 服務            | 網址                                                                                                                         |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 🖥️ **前端應用** | [https://twitch-monitoring-and-statistics-sy.vercel.app](https://twitch-monitoring-and-statistics-sy.vercel.app)             |
| 🔌 **後端 API** | 部署於 VPS（Docker），網址見部署設定                                                                                          |

> 📝 **注意**: 後端與 PostgreSQL 部署在同一台 VPS 上（Docker）

---

## ✨ 功能亮點

### 🎥 實況主儀表板 (Streamer Dashboard)

| 功能             | 說明                                                |
| ---------------- | --------------------------------------------------- |
| **會話統計總覽** | 即時顯示總直播時數、場次數量、平均時長              |
| **開台趨勢圖表** | Recharts 折線圖，依日或依週顯示開台時數與場數，支援 7d/30d/90d 切換 |
| **直播熱力圖**   | 視覺化每週各時段的直播頻率分布                      |
| **訂閱趨勢分析** | 訂閱人數變化與增長率計算                            |
| **偏好設定**     | 自訂顯示/隱藏區塊，設定自動儲存至 localStorage      |
| **收益分析**     | 訂閱／Bits 收益統計、綜合報表與匯出（`dashboard/streamer/revenue`） |

### 👤 觀眾儀表板 (Viewer Dashboard)

| 功能             | 說明                                               |
| ---------------- | -------------------------------------------------- |
| **個人觀影統計** | 追蹤在各頻道的觀看時數、留言數、表情符號使用       |
| **聊天互動分析** | 留言趨勢圖、互動類型分佈（訂閱/Cheer/Raid 等）     |
| **足跡總覽**     | 🏆 成就徽章系統 + 六維雷達圖分析觀眾投入畫像       |
| **可拖拽佈局**   | 使用 `react-grid-layout` 實現自訂儀表板排版        |
| **隱私控制**     | 明確同意（未同意暫停收集）、收集開關 2 項（每日觀看時數、聊天訊息）＋顯示開關 8 項（關閉後遮罩隱藏、排名不納入計算）、資料匯出、帳號刪除 |

### 🤖 自動化資料收集

| 功能                 | 說明                                                  |
| -------------------- | ----------------------------------------------------- |
| **自動追蹤同步**     | 同意後自動同步 Twitch 追蹤清單（登入後或同意完成時觸發），並每小時背景更新 |
| **開台監控**         | 輪詢 + EventSub 監測追蹤頻道的開台狀態、觀眾數與遊戲分類 |
| **擴充功能心跳**     | Chrome 擴充功能每 30 秒心跳回報實測觀看時長（見 `extension/README.md`） |
| **觀看時間推算**     | 透過聊天室活動智慧推算實際觀看時數（分段計時邏輯）    |
| **Token 自動刷新**   | 實作 RefreshingAuthProvider，自動維護長期連線         |
| **EventSub Webhook** | 使用 Twurple EventSubMiddleware 即時接收開台/下播事件 |

### ⚡ WebSocket 即時推送

| 功能               | 說明                                                |
| ------------------ | --------------------------------------------------- |
| **即時數據更新**   | 使用 Socket.IO 推送開台狀態等即時事件（延遲未做量測宣稱） |
| **推送為主、輪詢為輔** | Socket.IO 推送即時更新，另有低頻輪詢（20–60 秒）補齊觀眾數等資料 |
| **智慧重連**       | 網路斷線自動重連，確保持久穩定連線                  |

### 🔐 認證與安全

- **Twitch OAuth 2.0** 整合登入
- **JWT Token** 搭配 HttpOnly Cookie
- **雙重角色機制**：實況主自動獲得觀眾身份
- **同意紀錄**：明確同意已定案為預設（`CONSENT_MODE=explicit`）：登入不寫同意，橫幅接受全部、自訂確認或同意頁主動同意才寫入現行版本；未同意期間暫停收集（觀看、聊天、追蹤清單同步，Cheer 改匿名）。舊版登入自動寫入的同意不算明確同意，會重新徵求。定案與改法見 `docs/technical/pending-decisions.md`
- **Refresh token 輪換**：family + 代次輪換與重用撤銷，舊版 refresh token 一律拒絕（上線後需重新登入）；CSP nonce + strict-dynamic 強制執行（保留 report-uri 收集）。機制見 [`docs/technical/architecture/fullstack-architecture.md`](./docs/technical/architecture/fullstack-architecture.md) 與 [`front-end-architecture.md`](./docs/technical/architecture/front-end-architecture.md)，部署影響見 [`deploy/vps/README.md`](./deploy/vps/README.md)

---

## 🏗️ 技術架構

```
┌─────────────────────────────────────────────────────────────┐
│                      Frontend (Next.js 16)                  │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────┐  │
│  │ Streamer    │  │ Viewer      │  │ Privacy Settings    │  │
│  │ Dashboard   │  │ Dashboard   │  │ & Consent           │  │
│  └─────────────┘  └─────────────┘  └─────────────────────┘  │
│         │                │                    │             │
│         └────────────────┼────────────────────┘             │
│                          ▼                                  │
│               React Query (Data Fetching & Caching)                 │
└──────────────────────────┬──────────────────────────────────┘
                           │ HTTPS
                           ▼
┌─────────────────────────────────────────────────────────────┐
│                     Backend (Express.js)                    │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────┐  │
│  │ Auth Module │  │ Streamer    │  │ Viewer Module       │  │
│  │ (OAuth/JWT) │  │ Module      │  │ (Stats/Privacy)     │  │
│  └─────────────┘  └─────────────┘  └─────────────────────┘  │
│         │                │                    │             │
│         └────────────────┼────────────────────┘             │
│                          ▼                                  │
│                Prisma ORM + PostgreSQL (VPS)                │
│  ┌──────────────────────────────────────────────────────┐   │
│  │ Models 見 backend/prisma/schema.prisma（不寫死數量）│   │
│  │ LifetimeStats, Privacy, ExportJob, AuditLog...       │   │
│  └──────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────┘
                           │
                           ▼
              ┌─────────────────────────┐
              │   Twitch API (Twurple)  │
              │   • Helix API           │
              │   • Chat (IRC)          │
              │   • EventSub Webhook    │
              └─────────────────────────┘
```

### 前端技術棧

| 技術              | 版本    | 用途                    |
| ----------------- | ------- | ----------------------- |
| Next.js           | 16.x    | React 框架 (App Router) |
| React             | 19.x    | UI 函式庫               |
| TypeScript        | 5.x     | 類型安全                |
| TailwindCSS       | 4.x     | 樣式框架                |
| Recharts          | 3.x     | 資料視覺化圖表          |
| React Query       | 5.x     | 資料獲取與快取          |
| react-grid-layout | 2.x     | 可拖拽網格佈局          |
| Lucide React      | 0.577.x | 圖示庫                  |

> 版本以 `frontend/package.json` 為準，上表僅列主版號避免過期。

### 後端技術棧

| 技術           | 版本   | 用途               |
| -------------- | ------ | ------------------ |
| Node.js        | ^20.19 或 ≥22.12（CI 用 22） | 執行環境 |
| Express        | 5.x    | HTTP 框架          |
| TypeScript     | 5.x    | 類型安全           |
| Prisma         | 7.x    | ORM                |
| PostgreSQL     | -      | 資料庫（VPS 本機） |
| Twurple        | 8.x    | Twitch API 客戶端  |
| Socket.IO      | 4.x    | WebSocket 即時推送 |
| BullMQ         | 5.x    | 佇列（Redis；記憶體佇列為備援） |
| node-cron      | 4.x    | 排程任務           |
| Archiver       | 7.x    | 資料匯出 ZIP 打包  |

> 版本以 `backend/package.json` 為準，上表僅列主版號避免過期。

### 測試工具

| 工具                  | 用途             |
| --------------------- | ---------------- |
| Jest                  | 單元與整合測試   |
| React Testing Library | 元件測試         |
| Playwright            | E2E 跨瀏覽器測試 |
| Supertest             | API 端點測試     |

---

## 📊 專案進度

### Epic 1: 實況主分析儀表板 ✅ 100%

| Story | 名稱                 | 狀態 | 完成日期   |
| ----- | -------------------- | ---- | ---------- |
| 1.1   | 實況主登入與頻道綁定 | ✅   | 2025-12-09 |
| 1.2   | 會話統計總覽         | ✅   | 2025-12-09 |
| 1.3   | 時間與頻率圖表       | ✅   | 2025-12-10 |
| 1.4   | 訂閱趨勢 (Lite)      | ✅   | 2025-12-10 |
| 1.5   | 儀表板 UX 偏好設定   | ✅   | 2025-12-11 |

### Epic 2: 觀眾參與度分析 ✅ 100%

| Story | 名稱                  | 狀態 | 完成日期   |
| ----- | --------------------- | ---- | ---------- |
| 2.1   | 觀眾登入與授權        | ✅   | 2025-12-12 |
| 2.2   | 觀看時數統計          | ✅   | 2025-12-12 |
| 2.3   | 聊天與互動分析        | ✅   | 2025-12-16 |
| 2.4   | 足跡總覽儀表板        | ✅   | 2025-12-17 |
| 2.5   | 隱私與授權控制 (GDPR) | ✅   | 2025-12-17 |

### Epic 3: 資料收集與自動化 ✅ 100%

| Story | 名稱                 | 狀態 | 完成日期   |
| ----- | -------------------- | ---- | ---------- |
| 3.1   | Token 自動管理       | ✅   | 2025-12-23 |
| 3.2   | 頻道追蹤清單同步     | ✅   | 2025-12-18 |
| 3.3   | 即時開台狀態監控     | ✅   | 2025-12-19 |
| 3.4   | 觀看時間智慧推算     | ✅   | 2025-12-22 |
| 3.5   | 聊天室訊息監聽與存儲 | ✅   | 2025-12-22 |
| 3.6   | 背景排程與錯誤處理   | ✅   | 2025-12-23 |
| 3.7   | EventSub Webhook     | ✅   | 2025-12-23 |

### Epic 4～10（與 PROJECT-STATUS.md 對齊）

Epic 編號以 `docs/epics/` 各檔標題與
[`PROJECT-STATUS.md`](./PROJECT-STATUS.md)「已完成 Epic 總覽」為準；
Epic 文件本身是歷史規劃紀錄（檔內有現況標頭），
完成狀態以下表與 PROJECT-STATUS.md 為準：

| Epic | 名稱 | 狀態 |
| ---- | ---- | ---- |
| 4 | 實況主快速操作中心（設定模板、收益分析、報表匯出） | ✅ 已完成 |
| 5 | 即時通知與事件系統（WebSocket 推送、Raid Alert；聊天室即時鏡像未實作） | ✅ 已完成（鏡像除外） |
| 6 | 進階資料收集與自動化（VOD/Clips 同步等） | ✅ 已完成 |
| 7 | 社群互動管理 | ⏳ 規劃中（歷史時程已過期，待重新規劃） |
| 8 | 直播控制與預測 | ⏳ 規劃中（同上） |
| 9 | 進階自動化與互動圖層 | ⏳ 規劃中（同上） |
| 10 | 瀏覽器擴充功能（觀看時長追蹤） | ✅ 已完成 |

深色/淺色主題與多語言（next-intl）已實作；PWA 目前僅 manifest，
無 service worker，離線支援未實作。Google Analytics 僅在 build
時設定 `NEXT_PUBLIC_GA_ID` 時才可能載入，且同意閘門預設啟用：
未同意（橫幅接受全部或設定頁 GA 開關）不載入，匿名訪客不載入；
`NEXT_PUBLIC_GA_REQUIRE_CONSENT=false` 才退回設了就載入（不建議）。
自動備份：
repo 已備每日備份腳本與 crontab 範例，但 VPS 尚未啟用、還原
未演練（見 `deploy/vps/README.md`「DB 備份與還原」）。

---

## 🧪 測試覆蓋

測試套件涵蓋後端、前端、extension 與 Playwright E2E。CI 的阻擋 `e2e` job 以正式建置跑 `frontend/e2e/` 下全部 spec（含 cross-browser）的 chromium 專案（清單見 [`frontend/e2e/README.md`](./frontend/e2e/README.md)）；firefox/webkit 由 `e2e-nightly.yml` 每日全跑，`e2e-fullstack` job 另以真後端 + PostgreSQL/Redis + seed 資料跑全端路徑。實際數量以 CI 結果為準，不在此寫死。

---

## 📁 專案結構

```
Twitch-monitoring-and-statistics-system/
├── frontend/                    # Next.js 前端
│   ├── src/
│   │   ├── app/                 # App Router 頁面
│   │   │   ├── [locale]/        # dashboard/（streamer、viewer）、
│   │   │   │                    # auth/、privacy-policy/
│   │   │   ├── api/             # Next route handlers（auth 代理等）
│   │   │   └── auth/            # OAuth callback route handler
│   │   ├── features/            # auth/、privacy/、socket/、theme/、
│   │   │                        # streamer-dashboard/、viewer-dashboard/、
│   │   │                        # viewer-settings/
│   │   ├── components/          # 共用元件
│   │   ├── hooks/、lib/         # hooks 與工具（lib/api 為資料層）
│   │   └── i18n.ts、proxy.ts
│   ├── e2e/                     # Playwright E2E 測試
│   └── src/**/__tests__/        # Jest 單元測試（與原始碼同層）
│
├── backend/                     # Express 後端
│   ├── src/
│   │   ├── modules/             # auth/、streamer/、viewer/、
│   │   │                        # admin/、extension/
│   │   ├── services/            # 服務層（chat、helix、token、
│   │   │                        # websocket、export、privacy 等）
│   │   ├── jobs/                # 排程任務（總表見
│   │   │                        # docs/technical/scheduled-jobs.md）
│   │   ├── config/、db/、middlewares/、routes/、scripts/、utils/
│   │   └── server.ts
│   └── prisma/                  # schema.prisma 與 migrations/
│
├── extension/                   # Chrome 擴充功能（觀看時長追蹤）
├── deploy/vps/                  # VPS 部署入口、範本與維運文件
├── scripts/                     # audit 等 repo 層級腳本
├── docs/
│   ├── adr/                     # 架構決策紀錄
│   ├── epics/、planning/        # 歷史規劃文件（檔內有現況標頭）
│   ├── guides/                  # 使用指南
│   └── technical/               # 技術文件（含 api/openapi.yaml、
│                                # data-model.md、scheduled-jobs.md）
├── CHANGELOG.md、CONTRIBUTING.md、PROJECT-STATUS.md
└── Dockerfile                   # 後端正式映像（多階段建置）
```

---

## 🚀 快速開始

### 前置需求

- Node.js 20.19+ 或 22.12+（建議 22，與 CI 一致）
- npm 9.x 或更高版本
- [Twitch 開發者帳號](https://dev.twitch.tv/console/apps)（用於 OAuth）
- PostgreSQL（本機或 VM 上自行安裝；CI 使用 17 版）
- Redis（選用）：設定 `REDIS_URL` 後啟用 Redis 快取、BullMQ 佇列與 Socket.IO Redis adapter；未設定時自動退回記憶體佇列與本機快取，本機開發可不裝

### 1. 複製專案

```bash
git clone https://github.com/tingyu08/Twitch-monitoring-and-statistics-system.git
cd Twitch-monitoring-and-statistics-system
```

### 2. 安裝依賴

```bash
# 根目錄 workspaces 一次裝齊（backend/frontend/extension）
npm install

# 產生 Prisma Client（套件沒有 postinstall，漏了這步後端會啟動失敗；
# CI 也是在 typecheck/test 前先跑這步）
cd backend && npx prisma generate && cd ..
```

### 3. 環境變數設定

**後端 (`backend/.env`)**

```env
# Twitch OAuth
TWITCH_CLIENT_ID=your_twitch_client_id
TWITCH_CLIENT_SECRET=your_twitch_client_secret
TWITCH_REDIRECT_URI=http://localhost:3000/auth/twitch/callback

# PostgreSQL 資料庫（VM 本機 PostgreSQL）
DATABASE_URL=postgresql://<user>:<password>@localhost:5432/<db>
# 選填：Prisma CLI（migrate）專用連線；未設定時沿用 DATABASE_URL
# DIRECT_DATABASE_URL=postgresql://<user>:<password>@localhost:5432/<db>

# JWT
APP_JWT_SECRET=your_jwt_secret_key
# Viewer token 加密金鑰（必填，32 bytes base64；產生：openssl rand -base64 32）
VIEWER_TOKEN_ENCRYPTION_KEY=your_base64_32byte_key_here

# CORS
FRONTEND_URL=http://localhost:3000

# 伺服器
PORT=4000
NODE_ENV=development

# 選填：Redis（未設時退回記憶體佇列與本機快取）
# REDIS_URL=redis://localhost:6379
```

> 詳細設定步驟請參閱 [`backend/README-ENV-SETUP.md`](./backend/README-ENV-SETUP.md)

**前端 (`frontend/.env.local`)**

```env
NEXT_PUBLIC_API_URL=http://localhost:4000
NEXT_PUBLIC_BACKEND_URL=http://localhost:4000
# 登入必填擇一：建議 TWITCH_CLIENT_ID（server-only），
# NEXT_PUBLIC_TWITCH_CLIENT_ID 僅作 fallback，兩者皆未設登入會失敗
TWITCH_CLIENT_ID=your_twitch_client_id
```

### 4. 資料庫初始化

> `backend/prisma/migrations/0_init` 是 PostgreSQL 的 baseline
> （2026-12-11 重建）。新環境在 `backend/` 執行 `npx prisma migrate deploy`
> 建立資料表；既有正式資料庫首次接上 baseline 要先標記已套用
> （`prisma migrate resolve --applied 0_init`），**不要**直接跑
> `migrate deploy`。完整步驟（備份、比對、resolve）見
> [`backend/prisma/migrations/README.md`](./backend/prisma/migrations/README.md)。
> 部署流程目前不會自動跑 migration（見 `deploy/vps/deploy_entry.sh` 與 [`deploy/vps/README.md`](./deploy/vps/README.md)）。

### 5. 啟動開發伺服器

**啟動後端** (Terminal 1)

```bash
cd backend
npm run dev
# 伺服器運行於 http://localhost:4000
```

**啟動前端** (Terminal 2)

```bash
cd frontend
npm run dev
# 應用運行於 http://localhost:3000
```

### 6. 啟動 Cloudflare Tunnel (EventSub 測試用)

若需測試 EventSub Webhook，需要一個公開的 HTTPS URL。使用 Cloudflare Tunnel 可快速生成臨時網址：

**下載 cloudflared**

從
[Cloudflare 官方](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
下載對應平台的 `cloudflared` 執行檔，放置於專案根目錄。

**啟動 Tunnel** (Terminal 3)

```bash
# Windows
.\cloudflared.exe tunnel --url http://localhost:4000

# macOS / Linux
./cloudflared tunnel --url http://localhost:4000
```

啟動後會顯示類似以下輸出：

```
Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):
https://random-name-here.trycloudflare.com
```

**設定環境變數**

將生成的 URL 填入 `backend/.env`：

```env
EVENTSUB_ENABLED=true
EVENTSUB_SECRET=your_random_secret_string
EVENTSUB_CALLBACK_URL=https://random-name-here.trycloudflare.com
```

> ⚠️ 注意：每次重啟 Cloudflare Tunnel 會生成新的 URL，需重新更新 `.env` 並重啟後端。

### 7. 瀏覽器擴充功能（選用）

Chrome 擴充功能（觀看時長追蹤）的建置、載入、權限與除錯見
[`extension/README.md`](./extension/README.md)。正式建置必須設定
`VITE_API_BASE_URL`（後端 origin），未設會直接建置失敗。

### 8. 開始使用

1. 訪問 http://localhost:3000
2. 依要用的功能選登入方式：
   - 「觀眾登入」（Viewer sign-in）：只授權讀取追蹤清單，
     登入後進觀眾儀表板
   - 「實況主登入（授權收益與設定）」（Streamer sign-in）：
     另授權收益、頻道設定與 Bits，登入後進實況主儀表板
3. 在 Twitch 頁面完成授權
4. 首次登入請在同意橫幅選擇是否允許收集資料；未同意前不收集
   觀看與聊天資料，也不同步追蹤清單，觀眾儀表板會是空的。
   自己頻道的開台場次、公開影片與剪輯，以及實況主登入授權後
   的訂閱快照與 Bits，不檢查這項同意，仍會記錄

---

## 🛠️ 正式環境維運（與本機初始化分開）

以下只適用正式 VPS／部署，不屬於上方本機快速開始。
完整步驟（人工回滾、DB 備份還原、金鑰輪換、事故處理、
從零建置）見 [`deploy/vps/README.md`](./deploy/vps/README.md)；
migration 套用與復原見
[`backend/prisma/migrations/README.md`](./backend/prisma/migrations/README.md)。

> **CI 只部署 main 最新提交（第 6 輪審查 CF）**：`deploy-backend` 遇到非最新提交會略過部署，
> run 仍顯示成功但帶有「未部署（非 main 最新提交）」warning。若較新提交的 backend CI 失敗，
> 線上不會更新，需人工處理，步驟見 [`deploy/vps/README.md`](./deploy/vps/README.md)。

> **lifetime 觀看欄位定義調整（第 6 輪審查 CJ）**：`totalSessions`、`avgSessionMinutes`、
> `firstWatchedAt`、`lastWatchedAt` 改為只算 `watchSeconds > 0` 的觀看日（純聊天日不計），
> 與頻道頁摘要一致。每日增量 job 不會把舊的偏高值往下修，部署後需手動跑一次
> 完整重算（受控管理腳本，必須帶確認旗標）：
> 本機 `npm --workspace backend run db:recompute:lifetime-stats -- --confirm-full-recompute`；
> 正式容器 `node backend/dist/scripts/recompute-lifetime-stats.js --confirm-full-recompute`。
> 完整重算會與心跳/訊息 flush
> 序列化（第 6 輪審查 KT），請在離峰時段手動執行，避免 flush 排隊逾時重排。
> 第 6 輪審查 DU：聊天訊息 flush 也不再以聊天時間寫 `firstWatchedAt`/`lastWatchedAt`
> （新列寫 NULL、既有列不更新），既有被聊天時間污染的值同樣要靠部署後跑一次完整重算修正。

> **DB session 時區必須是 UTC（第 3 輪審查 L7）**：schema 的 `DateTime` 欄位是
> `timestamp(3)`（無時區），多處 raw SQL 用 `::timestamptz` 與 `CURRENT_TIMESTAMP`
> 寫入，轉換依賴 session TimeZone；Prisma Client 寫的是 UTC 時刻值，兩邊漂移會
> 變成同一天的兩個 row。部署時手動套用
> `backend/prisma/legacy-manual-sql/manual_20261211_db_session_timezone_utc.sql`
>（`ALTER ROLE CURRENT_USER SET timezone = 'UTC'`；該檔案不會自動執行）。
> 新環境與既有正式 DB 的處理不同（新環境直接設定、既有資料非 UTC
> 先停下評估漂移），步驟見
> [`backend/prisma/migrations/README.md`](./backend/prisma/migrations/README.md)
> 「時區」一節，不要只看本段就動手。後端啟動時也會檢查
> session 時區，不是 UTC 時寫 error log（只 log，不自動修正）。

---

## 🔌 API 端點

> 下表為節錄；完整路由清單（method/path/認證）見 [docs/technical/api/openapi.yaml](docs/technical/api/openapi.yaml)，並有測試比對實際路由防過期。
> JSON 錯誤回應統一為 `{ error, code, details? }`（`code` 為機器可讀錯誤碼）。
> 監控已併入 `/api/admin/performance`（admin 白名單）；舊 `/api/monitoring/*`
> 僅在 `ENABLE_MONITORING=true` 時轉址至新路徑，不再是獨立實作。

### 認證

| 方法 | 端點                        | 說明                |
| ---- | --------------------------- | ------------------- |
| GET  | `/auth/twitch/login`          | 初始化 Twitch OAuth |
| GET  | `/auth/twitch/callback` | OAuth 回調          |
| GET  | `/api/auth/me`              | 取得當前使用者      |
| POST | `/api/auth/logout`          | 登出                |

### 實況主

| 方法 | 端點                        | 說明         |
| ---- | --------------------------- | ------------ |
| GET  | `/api/streamer/me/summary`     | 統計總覽     |
| GET  | `/api/streamer/me/time-series` | 時間序列資料 |
| GET  | `/api/streamer/me/heatmap`     | 熱力圖資料   |
| GET  | `/api/streamer/me/subscription-trend`  | 訂閱趨勢     |

### 觀眾

| 方法 | 端點                                    | 說明             |
| ---- | --------------------------------------- | ---------------- |
| GET  | `/api/viewer/channels`                  | 追蹤的頻道列表 |
| GET  | `/api/viewer/stats/:channelId`          | 頻道觀看統計     |
| GET  | `/api/viewer/:viewerId/channels/:channelId/message-stats`             | 聊天統計         |
| GET  | `/api/viewer/:viewerId/channels/:channelId/lifetime-stats` | 全時段統計       |

### 隱私控制

| 方法  | 端點                                  | 說明         |
| ----- | ------------------------------------- | ------------ |
| GET   | `/api/viewer/privacy/settings`        | 取得隱私設定 |
| PUT   | `/api/viewer/privacy/settings`        | 更新隱私設定 |
| POST  | `/api/viewer/privacy/export`          | 請求資料匯出 |
| GET   | `/api/viewer/privacy/export/:jobId`   | 檢查匯出狀態 |
| POST  | `/api/viewer/privacy/delete-account`  | 請求刪除帳號 |
| POST  | `/api/viewer/privacy/cancel-deletion` | 撤銷刪除請求 |

---

## 🧪 測試

### 執行測試

以下指令都在 repo 根目錄執行（用 `--workspace`，可連續貼上）：

```bash
npm --workspace frontend test          # 前端單元測試 (Jest)
npm --workspace backend test           # 後端單元測試（用 npm test，
                                       # 不要裸跑 npx jest：script 帶
                                       # --experimental-vm-modules）
npm --workspace extension test         # extension 單元測試 (Vitest)

# E2E 測試 (Playwright)：首次先裝瀏覽器
cd frontend && npx playwright install chromium && cd ..
                                       # 跨瀏覽器再加 firefox webkit
npm --workspace frontend run test:e2e:chrome
                                       # 只跑 chromium（test:e2e 預設
                                       # 跑三個 project，沒裝齊會失敗）
npm --workspace frontend run test:e2e:all
                                       # chromium + firefox + webkit

# 測試覆蓋率報告
npm --workspace backend run test:coverage
npm --workspace frontend test -- --coverage
```

單一測試檔／名稱的範例（名稱須對得到 repo 內實際測試）見
[`AGENTS.md`](./AGENTS.md)；E2E 清單與 CI 分工見
[`frontend/e2e/README.md`](./frontend/e2e/README.md)。

---

## 📝 開發規範

### 程式碼風格

- 遵循 ESLint 規則
- 使用 Prettier 格式化
- TypeScript：前後端皆 `strict: true`（後端第 6 輪審查 VT 開啟完整 strict）
- 功能模組化組織

### Git Commit 規範

```
feat: 新功能
fix: 修復 Bug
docs: 文件更新
style: 程式碼格式調整
refactor: 重構
test: 測試相關
chore: 建置/工具相關
```

### 分支策略

- `main` - 唯一長期分支（穩定生產版本，CI 只部署 main 最新提交）
- `feature/*`、`fix/*` - 短期功能/修復分支（命名慣例；repo 目前沒有 `develop` 分支）

---

## 📚 文件

| 類型         | 路徑                  | 說明              |
| ------------ | --------------------- | ----------------- |
| User Stories | `/docs/planning/stories/`      | 歷史需求文件（不代表現況） |
| 進度追蹤     | `PROJECT-STATUS.md`   | 專案狀態報告      |
| 架構文件     | `/docs/technical/architecture/` | 系統架構說明      |
| 技術文件     | `/docs/technical/`    | 技術與除錯紀錄    |
| 架構決策     | `/docs/adr/`          | ADR（架構決策紀錄） |
| 變更紀錄     | `CHANGELOG.md`        | 使用者可見變更    |
| 維運步驟     | `/deploy/vps/README.md` | 回滾、還原、輪換、事故處理 |

---

## 🤝 貢獻指南

歡迎提交 Pull Request！請確保：

1. 程式碼遵循專案風格規範
2. 新增功能包含對應測試
3. 所有測試通過
4. Commit 訊息清晰明確
5. 更新相關文件

---

## 📄 授權

本專案採用 [MIT License](./LICENSE)。授權不涵蓋 Twitch 商標，
相依套件依各自授權條款。

---

## 👨‍💻 作者

**Terry Lin** (tingyu08)

- GitHub: [@tingyu08](https://github.com/tingyu08)
- Email: terryapp0815@gmail.com

---

## 🙏 致謝

- [Twitch API](https://dev.twitch.tv/) - 提供直播數據
- [Twurple](https://twurple.js.org/) - Twitch API 客戶端
- [Next.js](https://nextjs.org/) - React 框架
- [Recharts](https://recharts.org/) - 圖表庫
- [Prisma](https://www.prisma.io/) - 資料庫 ORM
- [PostgreSQL](https://www.postgresql.org/) - 資料庫
- [Playwright](https://playwright.dev/) - E2E 測試框架

---

## 📬 聯絡方式

如有問題或建議，歡迎：

- 提交 [Issue](https://github.com/tingyu08/Twitch-monitoring-and-statistics-system/issues)
- 發送 Email: terryapp0815@gmail.com
- 在 [Discussions](https://github.com/tingyu08/Twitch-monitoring-and-statistics-system/discussions)
  討論

---

<p align="center">
  <strong>⭐ 如果這個專案對你有幫助，請給個星星支持！</strong>
</p>
