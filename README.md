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
| **會話統計總覽** | 即時顯示總直播時數、場次數量、平均時長、巔峰觀眾    |
| **觀眾趨勢圖表** | Recharts 繪製的時間序列折線圖，支援 7d/30d/90d 切換 |
| **直播熱力圖**   | 視覺化每週各時段的直播頻率分布                      |
| **訂閱趨勢分析** | 訂閱人數變化與增長率計算                            |
| **偏好設定**     | 自訂顯示/隱藏區塊，設定自動儲存至 localStorage      |

### 👤 觀眾儀表板 (Viewer Dashboard)

| 功能             | 說明                                               |
| ---------------- | -------------------------------------------------- |
| **個人觀影統計** | 追蹤在各頻道的觀看時數、留言數、表情符號使用       |
| **聊天互動分析** | 留言趨勢圖、互動類型分佈（訂閱/Cheer/Raid 等）     |
| **足跡總覽**     | 🏆 成就徽章系統 + 六維雷達圖分析觀眾投入畫像       |
| **可拖拽佈局**   | 使用 `react-grid-layout` 實現自訂儀表板排版        |
| **隱私控制**     | 收集開關（10 項中 2 項實際生效：每日觀看時數、聊天訊息；其餘 8 項標示「尚未生效」）、資料匯出、帳號刪除 |

### 🤖 自動化資料收集

| 功能                 | 說明                                                  |
| -------------------- | ----------------------------------------------------- |
| **自動追蹤同步**     | 登入即自動同步 Twitch 追蹤清單，並每小時背景更新      |
| **即時開台監控**     | 精確監測追蹤頻道的開台狀態、觀眾數與遊戲分類          |
| **觀看時間推算**     | 透過聊天室活動智慧推算實際觀看時數（分段計時邏輯）    |
| **Token 自動刷新**   | 實作 RefreshingAuthProvider，自動維護長期連線         |
| **EventSub Webhook** | 使用 Twurple EventSubMiddleware 即時接收開台/下播事件 |

### ⚡ WebSocket 即時推送 (New!)

| 功能               | 說明                                                |
| ------------------ | --------------------------------------------------- |
| **毫秒級數據更新** | 使用 Socket.IO 實現即時推送，延遲從 3 秒降至 ~200ms |
| **推送為主、輪詢為輔** | Socket.IO 推送即時更新，另有低頻輪詢（20–60 秒）補齊觀眾數等資料 |
| **智慧重連**       | 網路斷線自動重連，確保持久穩定連線                  |
| **節省資源**       | 大幅減少 API 請求次數，節省資料庫查詢與雲端免費額度 |

### 🔐 認證與安全

- **Twitch OAuth 2.0** 整合登入
- **JWT Token** 搭配 HttpOnly Cookie
- **雙重角色機制**：實況主自動獲得觀眾身份
- **同意紀錄**：目前登入即寫入同意時間（`consentedAt`）；同意是否需獨立明確流程屬待使用者決策的 GDPR 事項，尚未定案
- **Refresh token 輪換**：family + 代次輪換與重用撤銷，舊版 refresh token 一律拒絕（上線後需重新登入）；CSP nonce 以 Report-Only 先行。機制見 [`docs/technical/architecture/fullstack-architecture.md`](./docs/technical/architecture/fullstack-architecture.md) 與 [`front-end-architecture.md`](./docs/technical/architecture/front-end-architecture.md)，部署影響見 [`deploy/vps/README.md`](./deploy/vps/README.md)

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

### Epic 5: 即時推送與進階功能 🔄 進行中

| Story | 名稱                 | 狀態 | 完成日期   |
| ----- | -------------------- | ---- | ---------- |
| 5.1   | WebSocket 即時推送   | ✅   | 2025-12-29 |
| 5.2   | 即時通知系統 (Toast) | ✅   | 已實作     |
| 5.3   | 聊天室即時鏡像       | ⏳   | 規劃中     |

### 未來規劃 (Epic 6~7)

- **Epic 6**: 使用者體驗優化
  - 深色/淺色主題切換（已實作）
  - 行動裝置 RWD 優化
  - 多語言支援 (i18n)（已實作，next-intl）
  - PWA：目前僅 manifest，無 service worker，離線支援未實作

- **Epic 7**: 營運監控與維護
  - 錯誤追蹤與告警整合
  - Google Analytics 整合（程式已實作，僅在 build 時設定 `NEXT_PUBLIC_GA_ID` 時載入、同意橫幅不控制；是否啟用待使用者決策，若啟用須先修訂隱私政策「僅使用必要的 Cookie」敘述，見 `PROJECT-STATUS.md` 待使用者事項）
  - 自動備份機制（repo 內無自動備份排程／腳本，VPS 現行備份機制待確認）

---

## 🧪 測試覆蓋

測試套件涵蓋後端、前端、extension 與 Playwright E2E。CI 的阻擋 `e2e` job 跑 `frontend/e2e/` 下除 cross-browser 外全部 spec 的 chromium 專案（清單見 [`frontend/e2e/README.md`](./frontend/e2e/README.md)）；cross-browser spec 由 `playwright.config.ts` 在 CI 排除，在本機跑。實際數量以 CI 結果為準，不在此寫死。

---

## 📁 專案結構

```
Twitch-Analytics/
├── frontend/                    # Next.js 前端
│   ├── src/
│   │   ├── app/                 # App Router 頁面（[locale]/ 下）
│   │   │   ├── [locale]/dashboard/
│   │   │   │   ├── streamer/    # 實況主儀表板
│   │   │   │   └── viewer/      # 觀眾儀表板
│   │   │   │       ├── [channelId]/   # 頻道詳情
│   │   │   │       ├── footprint/     # 足跡總覽
│   │   │   │       └── settings/      # 隱私設定
│   │   │   ├── auth/            # 登入/錯誤頁
│   │   │   └── privacy-policy/  # 隱私政策
│   │   ├── api/                 # Next route handlers（auth 代理等）
│   │   ├── auth/                # OAuth callback route handler
│   │   ├── features/            # 功能模組
│   │   │   ├── auth/、privacy/、socket/、theme/
│   │   │   ├── streamer-dashboard/
│   │   │   └── viewer-dashboard/、viewer-settings/
│   │   ├── components/          # 共用元件
│   │   └── lib/                 # 工具函式
│   ├── e2e/                     # Playwright E2E 測試
│   └── src/**/__tests__/        # Jest 單元測試（與原始碼同層）
│
├── backend/                     # Express 後端
│   ├── src/
│   │   ├── modules/             # 功能模組
│   │   │   ├── auth/            # 認證 (OAuth/JWT)
│   │   │   ├── streamer/        # 實況主 API
│   │   │   ├── viewer/          # 觀眾 API
│   │   │   ├── admin/           # 管理 API（health/performance/tokens）
│   │   │   └── extension/       # 瀏覽器擴充功能 API
│   │   ├── services/            # 服務層
│   │   │   ├── account-deletion.service.ts
│   │   │   ├── data-export.service.ts
│   │   │   ├── privacy-consent.service.ts
│   │   │   ├── twitch-chat.service.ts
│   │   │   ├── twitch-helix.service.ts
│   │   │   └── ...
│   │   ├── jobs/                # 排程任務
│   │   └── db/                  # 資料庫連線
│   └── prisma/                  # Prisma Schema
│
├── extension/                   # Chrome 擴充功能（觀看時長追蹤）
└── docs/                        # 專案文件
    ├── epics/、planning/        # 規劃文件
    ├── guides/                  # 使用指南
    └── technical/               # 技術文件（含 api/openapi.yaml）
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
> 套用前先在正式環境跑 `SHOW TimeZone`：若已經是 UTC，這只是一道防護；若不是
> UTC，先停下來——既有資料可能已經漂移，那是資料遷移問題。後端啟動時也會檢查
> session 時區，不是 UTC 時寫 error log。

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
2. 點擊「使用 Twitch 登入」
3. 授權應用存取你的 Twitch 帳號
4. 進入儀表板查看統計數據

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

```bash
# 前端單元測試
cd frontend
npm test

# 後端單元測試
cd backend
npm test

# E2E 測試 (Playwright)
cd frontend
npm run test:e2e

# E2E 跨瀏覽器測試
npm run test:e2e:all

# 測試覆蓋率報告
npm test -- --coverage
```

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

授權條款待使用者確認：repo 目前沒有 `LICENSE` 檔案，在補上之前不宣稱任何授權條款。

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
