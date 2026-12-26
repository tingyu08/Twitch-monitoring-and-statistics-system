# 環境變數設定說明

## 必要環境變數

在 `backend/` 目錄下建立 `.env` 檔案，填入以下設定：

```env
# ─── Twitch OAuth ────────────────────────────────────────────
# 請到 https://dev.twitch.tv/console/apps 建立應用程式
TWITCH_CLIENT_ID=your_twitch_client_id_here
TWITCH_CLIENT_SECRET=your_twitch_client_secret_here
TWITCH_REDIRECT_URI=http://localhost:3000/auth/twitch/callback

# ─── PostgreSQL 資料庫（VM 本機）─────────────────────────────
DATABASE_URL=postgresql://<user>:<password>@localhost:5432/<db>

# 選填：Prisma CLI（migrate）專用連線；未設定時沿用 DATABASE_URL
# DIRECT_DATABASE_URL=postgresql://<user>:<password>@localhost:5432/<db>

# ─── JWT ─────────────────────────────────────────────────────
# 生產環境請使用強隨機字串（建議 64 字元以上）
APP_JWT_SECRET=dev-secret-change-in-production
# Viewer token 加密金鑰（必填，32 bytes base64；產生：openssl rand -base64 32）
VIEWER_TOKEN_ENCRYPTION_KEY=your_base64_32byte_key_here

# ─── 服務設定 ─────────────────────────────────────────────────
FRONTEND_URL=http://localhost:3000
PORT=4000
NODE_ENV=development
```

---

## 一、取得 Twitch OAuth 憑證

1. 前往 [Twitch Developer Console](https://dev.twitch.tv/console/apps)
2. 登入 Twitch 帳號，點擊 **Register Your Application**
3. 填寫應用程式資訊：
   - **Name**：你的應用程式名稱
   - **OAuth Redirect URLs**：`http://localhost:3000/auth/twitch/callback`
   - **Category**：Website Integration
4. 建立後取得：
   - **Client ID** → 填入 `TWITCH_CLIENT_ID`
   - **Client Secret**（點 New Secret 產生）→ 填入 `TWITCH_CLIENT_SECRET`

---

## 二、設定 PostgreSQL 資料庫

本專案使用 VM 本機的 **PostgreSQL** 作為資料庫，透過 Prisma ORM 存取。

### 建立資料庫與使用者

在 VM 上安裝 PostgreSQL 後，建立專用的使用者與資料庫（名稱與密碼請自行決定）：

```sql
CREATE USER <user> WITH PASSWORD '<password>';
CREATE DATABASE <db> OWNER <user>;
```

### 連線字串

| 用途 | 對應環境變數 |
|---|---|
| 應用程式執行（必填） | `DATABASE_URL` |
| Prisma CLI（migrate）專用（選填，未設定時沿用 `DATABASE_URL`） | `DIRECT_DATABASE_URL` |

連線字串格式：
```
postgresql://<user>:<password>@<host>:<port>/<db>
```

> 後端與 PostgreSQL 在同一台 VM 時 `<host>` 通常是 `localhost`，`<port>` 預設 `5432`。

### 資料庫 Schema 初始化

> `prisma/migrations/0_init` 是 PostgreSQL 的 baseline（2026-12-11 重建）。
> 新環境在 `backend/` 執行 `npx prisma migrate deploy` 建立資料表；
> 既有正式資料庫首次接上 baseline 要先標記已套用
> （`prisma migrate resolve --applied 0_init`），**不要**直接跑
> `migrate deploy`。完整步驟見
> [`prisma/migrations/README.md`](./prisma/migrations/README.md)。
> 部署流程目前不會自動跑 migration。

---

## 三、啟動後端

```bash
npm install   # 根目錄 workspaces 一次裝齊
cd backend && npx prisma generate && cd ..
npm run dev:backend
```

多數調校變數集中宣告於 `src/config/env-schema.ts` 並在啟動時驗證：
嚴格欄位非法會 fail-fast（錯誤訊息只列變數名與預期格式），
寬鬆欄位非法退回預設並警告；cron 表達式已收進 schema 字串直通
（語法啟動預檢），其餘 secrets、redirect URI 與 admin 白名單
刻意不進 schema（理由見該檔檔頭）。

啟動後終端不應出現以下警告：
- `TWITCH_CLIENT_ID 或 TWITCH_CLIENT_SECRET 尚未設定`
- Prisma 連線錯誤（表示 `DATABASE_URL` 設定有誤）

---

## 注意事項

- **不要**將 `.env` 檔案 commit 到版本控制，`.gitignore` 已排除
- 生產環境的變數放在 VPS 上的 `~/twitch/.env` 與 `docker-compose.yml`（不在 repo 裡），不要把生產值寫進 repo 的 `.env` 範例
- `DATABASE_URL` 必填（未設定時後端啟動即失敗）；`DIRECT_DATABASE_URL` 選填

---

## 四、選填：Redis / BullMQ 與多實例設定（DOC-5）

完整清單（必填／選填／調校）以 [`backend/.env.example`](./.env.example)
為準，並有測試（`src/__tests__/env-example-coverage.test.ts`）比對程式
實際讀取的變數，範例不會再悄悄缺項。重點選填項：

| 變數 | 作用 | 未設定時 |
|---|---|---|
| `REDIS_URL` | 啟用 Redis 快取、BullMQ 佇列（data-export / revenue-sync）、Socket.IO Redis adapter、rate-limit store | 退回記憶體佇列與本機快取，服務照常運作 |
| `REDIS_URI` / `REDIS_CONNECTION_STRING` | `REDIS_URL` 的舊平台別名（優先序較低） | — |
| `ENABLE_DISTRIBUTED_MODE` | `true` 時聊天監聽用資料庫分散式鎖協調多實例 | 單實例模式（預設）；單實例部署不要開 |
| `SESSION_WRITE_AUTHORITY` | 直播 session 寫入權威：`shared` / `job`（預設）/ `eventsub` | `job` |
| `ENABLE_MONITORING` | `true` 時開放舊 `/api/monitoring` 轉址至 `/api/admin/performance`（仍需 admin 白名單）；監控本體不受此開關影響 | 不開放舊路徑 |
| `TWITCH_VIEWER_REDIRECT_URI` | 僅作 OAuth `redirect_uri` 白名單的額外允許值；後端沒有 `/auth/viewer/callback` 路由 | 一般不用設 |

本機啟用 Redis 範例（需自行安裝/啟動 Redis）：

```env
REDIS_URL=redis://localhost:6379
```
