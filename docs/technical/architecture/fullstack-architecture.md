> 文件現況：現行（2026-12-26 標示，第 6 輪審查 ADR）；與程式碼不符時以程式碼為準。

# 全端架構（Full Stack Architecture）

> 第 6 輪審查 VL（DOC-2）改寫：舊版是動工前草稿（框架/ORM「三擇一」、
> 預期目錄），已依現行程式碼重寫為現況。與程式碼不符時以程式碼為準；
> API 合約見 `docs/technical/api/openapi.yaml`，前端細節見
> [`front-end-architecture.md`](./front-end-architecture.md)。

## 1. 組成元件（現況）

| 元件      | 技術                                                                 | 位置         |
| --------- | -------------------------------------------------------------------- | ------------ |
| 前端      | Next.js 16（App Router）+ React 19 + TypeScript，部署 Vercel         | `frontend/`  |
| 後端 API  | Express 5 + TypeScript，部署 VPS（Docker）                           | `backend/`   |
| 資料庫    | PostgreSQL + Prisma 7（schema：`backend/prisma/schema.prisma`）      | VPS 本機     |
| 即時推送  | Socket.IO 4（`backend/src/services/websocket.gateway.ts`）           | backend      |
| 快取/佇列 | Redis + BullMQ（選用；未設 `REDIS_URL` 退回記憶體佇列與本機快取）   | backend      |
| 排程      | node-cron jobs（`backend/src/jobs/`，由 `jobs/index.ts` 註冊）       | backend      |
| 擴充功能  | Vite + React 19，MV3；觀看心跳打 `POST /api/extension/heartbeat`     | `extension/` |
| Twitch    | OAuth 登入、Helix API、EventSub（Twurple `@twurple/eventsub-http`）  | backend      |

## 2. 資料流

```text
[Browser] ──HTTPS──> [Next.js 前端 (Vercel)] ──/api/*──> [Express 後端 (VPS)]
[Extension] ──heartbeat (Bearer JWT)──────────────────>        │
[Twitch EventSub] ──webhook /api/eventsub/event/:id──>         ├─> [PostgreSQL]
[Twitch Helix / IRC chat] <── jobs、chat listener ─────        └─> [Redis（選用）]
[Socket.IO] <──即時推送── 後端
```

- 前端只打自家後端 API（彙總後統計），不直接接觸 Twitch API。
- 觀看時數來源：聊天訊息推算 + extension 心跳（合併規則與已知限制見
  `docs/technical/watch-time-single-source.md`）。
- 認證：Twitch OAuth 後核發 JWT，httpOnly cookie（`auth_token` /
  `refresh_token`）；extension token 效期 7 天、Socket.IO token 60 秒，
  各有專用端點。Refresh token 採 family + 代次輪換：每次換發代次遞增，
  重用舊代次依差距分級撤銷（刪 family 或 bump tokenVersion 全裝置撤銷），
  舊版無 family 的 token 一律拒絕。Session 絕對上限預設 30 天
  （`SESSION_ABSOLUTE_MAX_DAYS`，設 0 停用），滑動續期不超過上限。

## 3. 後端模組切分（現況）

```text
backend/src/
  app.ts / server.ts     # Express 組裝、啟動與關機排水
  modules/
    auth/        # OAuth、JWT、refresh、socket-token
    viewer/      # 觀眾統計、隱私（匯出/刪帳/同意）、儀表板版面
    streamer/    # 實況主統計、頻道設定/範本、營收（revenue.*）
    extension/   # extension token 與心跳
    admin/       # 健康檢查、效能、token 管理（管理員）
  config/        # env-schema（集中宣告與啟動驗證）、env
  routes/        # client-error 回報、eventsub 狀態
  services/      # 跨模組服務（聊天監聽、EventSub、觀看時數、佇列等）
  jobs/          # node-cron 排程（同步、彙總、清理）
  middlewares/   # Zod 驗證（validate.middleware）、cache-control
  db/            # Prisma client 與連線池設定
  utils/         # 快取、Redis、錯誤、log 等共用工具
```

- 路由定義在各模組 `*.routes.ts`，掛載前綴見 `app.ts`；OpenAPI 文件與
  實際路由的一致性由 `backend/src/__tests__/openapi-routes.test.ts` 守住。
- 請求驗證用 Zod schema（`modules/*/*.schema.ts`）+ validation middleware；
  OpenAPI 的 request schema 對照這些 Zod schema 手寫。
- 監控已併入 `modules/admin/performance.routes.ts`（`/api/admin/performance`，
  admin 白名單）；舊 `/api/monitoring/*` 僅在 `ENABLE_MONITORING=true` 時
  302/307 轉址至新路徑，監控本體不受該開關影響。
- JSON 錯誤回應統一 `{ error, code, details? }`：後端一律經
  `utils/error-response.ts` 的 `sendError`（限流用同檔共用 body），
  前端 route handler 經 `lib/server/error-response.ts` 的 `errorResponse`；
  兩邊都有 eslint 守門擋手寫錯誤形狀。
- 摘要刷新佇列在 `services/summary-refresh-queue.service.ts`
  （handler 由 `jobs/summary-refresh-wiring` 注入註冊）；
  token 刷新落庫統一經 `services/token-persistence.ts`。
- 依賴方向（ARC-2）由 backend eslint `no-restricted-imports` 強制：
  utils 不得 import modules/services/jobs，services 不得 import
  modules/jobs，jobs 不得 import modules；HTTP 層（controller/routes/
  middleware）只做 HTTP，不得 import `db/prisma` 直查，查詢一律放
  `*.service.ts`（ZT/ZY 預設禁止；viewer-privacy/health/auth.middleware
  已全數清完，不得新增逐行 disable 放行直查）。
- 前後端 TypeScript 皆開 `strict`（後端 `backend/tsconfig.json` 第 6 輪審查 VT 開啟）。

## 4. 部署拓樸

前端 Vercel、後端與 PostgreSQL 同一台 VPS（Docker）。CI 與部署流程見
`docs/guides/ci-and-deployment-notes.md` 與 `deploy/vps/README.md`；
部署不會自動跑 migration。
