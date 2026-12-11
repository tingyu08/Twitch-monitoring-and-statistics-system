# 環境變數設定說明

## 必要環境變數

在 `backend/` 目錄下建立 `.env` 檔案，填入以下設定：

```env
# ─── Twitch OAuth ────────────────────────────────────────────
# 請到 https://dev.twitch.tv/console/apps 建立應用程式
TWITCH_CLIENT_ID=your_twitch_client_id_here
TWITCH_CLIENT_SECRET=your_twitch_client_secret_here
TWITCH_REDIRECT_URI=http://localhost:3000/auth/callback

# ─── PostgreSQL 資料庫（VM 本機）─────────────────────────────
DATABASE_URL=postgresql://<user>:<password>@localhost:5432/<db>

# 選填：Prisma CLI（migrate）專用連線；未設定時沿用 DATABASE_URL
# DIRECT_DATABASE_URL=postgresql://<user>:<password>@localhost:5432/<db>

# ─── JWT ─────────────────────────────────────────────────────
# 生產環境請使用強隨機字串（建議 64 字元以上）
APP_JWT_SECRET=dev-secret-change-in-production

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
   - **OAuth Redirect URLs**：`http://localhost:3000/auth/callback`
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

### 執行資料庫 Migration

```bash
cd backend
npx prisma migrate deploy   # 套用所有 migration（生產 / CI 用）
# 或開發時使用：
npx prisma migrate dev
```

---

## 三、啟動後端

```bash
cd backend
npm install
npm run dev
```

啟動後終端不應出現以下警告：
- `TWITCH_CLIENT_ID 或 TWITCH_CLIENT_SECRET 尚未設定`
- Prisma 連線錯誤（表示 `DATABASE_URL` 設定有誤）

---

## 注意事項

- **不要**將 `.env` 檔案 commit 到版本控制，`.gitignore` 已排除
- 生產環境（Zeabur / Railway 等）請在平台的環境變數設定介面填入，不要使用 `.env` 檔
- `DATABASE_URL` 必填（未設定時後端啟動即失敗）；`DIRECT_DATABASE_URL` 選填
