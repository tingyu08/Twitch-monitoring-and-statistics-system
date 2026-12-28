> 文件現況：現行（2026-12-26 標示，第 6 輪審查 ADR）；與程式碼不符時以程式碼為準。

# 後端技術棧指南

本文件說明專案後端的技術選擇與開發指南。版本以 `backend/package.json` 與根目錄 `package-lock.json` 鎖定值為準（2026-12-28 對照）。

## 技術棧總覽

| 類別         | 技術            | 版本   | 用途                  |
| ------------ | --------------- | ------ | --------------------- |
| **語言**     | TypeScript      | 5.x（lock 鎖定 5.9.3；`package.json` 範圍 ^5.6.3） | 類型安全的 JavaScript |
| **執行環境** | Node.js         | ^20.19 或 ≥22.12（CI 用 22） | JavaScript 執行時 |
| **Web 框架** | Express         | 5.x    | HTTP 伺服器與路由     |
| **ORM**      | Prisma          | 7.x    | 資料庫抽象層          |
| **資料庫**   | PostgreSQL      | -      | VM 本機 PostgreSQL    |

## Twitch 整合架構

### 核心套件：Twurple

專案使用 **Twurple** 作為 Twitch 整合的核心技術：

| 套件            | 用途                    |
| --------------- | ----------------------- |
| `@twurple/api`  | Twitch Helix API 客戶端 |
| `@twurple/auth` | OAuth Token 管理        |
| `@twurple/chat` | Twitch 聊天室監聽       |
| `@twurple/eventsub-http` | EventSub Webhook（EventSubMiddleware） |

### 直接 HTTP 呼叫（Twurple 例外）

多數 Twitch Helix／聊天／EventSub 走 Twurple，app token 與
`RefreshingAuthProvider` 的自動刷新走 `@twurple/auth`；下列
現行路徑直接以 axios 或原生 `fetch` 呼叫，新功能不要比照擴大：

| 用途 | 說明 |
| ---- | ---- |
| Twitch OAuth／token | `twitch-oauth.client.ts`（token 交換、刷新、validate，axios；刷新由 `token-refresh.ts` 呼叫）、`token-validation.service.ts`（validate，axios）、`twitch-token-revocation.ts`（revoke，fetch） |
| Helix `GET /users` | `twitch-oauth.client.ts` 登入取使用者資訊（axios） |
| Helix `GET/PATCH /channels` | `streamer-settings.service.ts` 讀寫頻道設定（fetch） |
| Helix `GET /search/categories` | `streamer-settings.service.ts` 遊戲分類搜尋（fetch） |
| 告警 webhook | `alerting.service.ts` 以 fetch 送 Discord／Slack 相容 payload（非 Twitch） |

---

## 開發決策指南

### 新增功能時的技術選擇

```
功能需求
   │
   ├── 與 Twitch 相關？
   │      │
   │      ├── 是 → 使用 Twurple ✅（例外見上節清單）
   │      │       • @twurple/api (Helix API)
   │      │       • @twurple/chat (聊天監聽)
   │      │       • @twurple/eventsub-http (事件訂閱)
   │      │
   │      └── 否 → 原生 fetch 或 axios（必帶逾時）
   │              • 第三方 API
   │              • 其他 HTTP 請求
```

### 具體示例

| 需求          | 技術選擇               | 原因             |
| ------------- | ---------------------- | ---------------- |
| 獲取用戶資訊  | `@twurple/api`         | Twitch Helix API |
| 監聽聊天訊息  | `@twurple/chat`        | Twitch IRC       |
| Discord／Slack 告警 webhook | 原生 `fetch`（`alerting.service.ts`） | 非 Twitch API    |
| EventSub 訂閱 | `@twurple/eventsub-http` | Twitch 事件      |

---

## 服務層架構

```
backend/src/services/（Twitch 相關節錄；其餘服務見目錄本身）
├── twurple-auth.service.ts      # App access token 提供者
├── twitch-helix.service.ts      # Helix API (使用 @twurple/api)
├── twitch-chat.service.ts       # 聊天監聽 (使用 @twurple/chat)
├── twurple-eventsub.service.ts  # EventSub facade (使用 @twurple/eventsub-http)
├── twurple-eventsub-{context,lifecycle,reconcile,subscriptions,handlers}.ts  # EventSub 拆分模組
├── twitch-auth-provider.ts      # chat/helix/revenue 共用 auth provider 工廠
├── token-persistence.ts         # token 刷新落庫唯一入口
└── unified-twitch.service.ts    # 統一服務層
```

### 服務職責

| 服務                        | 職責                           |
| --------------------------- | ------------------------------ |
| `twurple-auth.service.ts`   | App access token 提供者        |
| `twitch-helix.service.ts`   | 用戶、頻道、直播、追蹤者 API   |
| `twitch-chat.service.ts`    | 聊天室連接、訊息監聽、事件處理 |
| `twurple-eventsub.service.ts` | EventSub facade（實作分至 twurple-eventsub-context/lifecycle/reconcile/subscriptions/handlers） |
| `twitch-auth-provider.ts`   | 統一 onRefresh 落庫與失敗處理   |
| `token-persistence.ts`      | access/refresh 落庫唯一入口     |
| `unified-twitch.service.ts` | 整合所有服務，提供高階 API     |

---

## 不再使用的技術

以下技術已被移除或取代：

| 技術                       | 狀態          | 取代方案                |
| -------------------------- | ------------- | ----------------------- |
| `tmi.js`                   | ❌ 已移除     | `@twurple/chat`         |

---

## 環境變數

完整清單以 `backend/.env.example` 為準；多數調校變數集中宣告於
`backend/src/config/env-schema.ts` 並在啟動時驗證（嚴格欄位非法
fail-fast）。cron 表達式已收進 schema 字串直通（語法啟動預檢）；其餘
secrets、redirect URI 與 admin 白名單刻意不進 schema（理由見該檔檔頭）。

```bash
# Twitch OAuth（Twurple 與 `twitch-oauth.client.ts` 共用）
TWITCH_CLIENT_ID=your_client_id
TWITCH_CLIENT_SECRET=your_client_secret

# 聊天監聽（Twurple Chat）
# 啟用聊天監聽必填：聊天 bot 使用的實況主 streamerId（Streamer 資料表的 id，非 Twitch user id）。
# 只會使用這位實況主自己登入時授權的 token 連 IRC；該帳號須先在瀏覽器
# 網址列開前端的 /api/auth/login?mode=bot 授權，DB 才有含 chat:read
# 的有效 token，一般登入沒有 chat:read，缺 scope 時監聽停用。
# 未設定時聊天室監聽停用（啟動時 log 警告），不會改借其他登入使用者的
# token（第 6 輪審查 CI）。
# TWITCH_CHAT_BOT_STREAMER_ID=
# 僅限本機開發：未設定上面的 ID 時，改用最近更新的一筆登入者 token
# 連聊天室，缺 chat:read 就停用、不改挑下一筆。production 一律忽略；
# 請勿對含真實使用者資料的資料庫開啟。
# TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN=false
```

---

## 相關文件

- [Story 2.4: Twitch API 整合](../planning/stories/2.4.twitch-api-integration.md)
- [開發環境設定](../guides/dev-setup.md)
- [環境變數設定](../../backend/README-ENV-SETUP.md)（Redis/BullMQ 啟用方式見該檔第四節）
