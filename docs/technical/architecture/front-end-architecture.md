> 文件現況：現行（2026-12-26 標示，第 6 輪審查 ADR）；與程式碼不符時以程式碼為準。

# 前端架構（Frontend Architecture）

> 第 6 輪審查 VL（DOC-2）改寫：舊版是動工前草稿（狀態管理/圖表庫「二擇一」、
> 預期目錄），已依現行程式碼重寫為現況。與程式碼不符時以程式碼為準；
> 全端脈絡見 [`fullstack-architecture.md`](./fullstack-architecture.md)。

## 1. 技術棧（現況，見 `frontend/package.json`）

- Next.js 16（App Router）+ React 19 + TypeScript（strict）
- Tailwind CSS 4；圖表 Recharts 3
- 資料取得：TanStack Query（React Query）5 為主，部分舊頁面仍用
  `useEffect` + `fetchWithRefresh`（遷移未完成，不要假設全站統一）
- i18n：next-intl，路由在 `src/app/[locale]/`，`localePrefix: "as-needed"`
  （預設 zh-TW 無前綴、en 帶前綴）。語言切換走整頁導覽到一律帶前綴的
  網址，讓 middleware 在 document 回應寫 `NEXT_LOCALE` cookie；站內
  軟導覽不寫 cookie，無前綴連結會被 Accept-Language 蓋回瀏覽器語言，
  選擇無法留存（見 `LocaleSwitcher`、`lib/reload-page.ts`）
- 測試：Jest（單元）+ Playwright（`frontend/e2e/`）

## 2. 目錄結構（現況）

```text
frontend/src/
  app/
    [locale]/        # 頁面：landing、auth、dashboard/{streamer,viewer}、privacy-policy
    api/             # Next route handlers（auth logout/refresh 代理、streamer dashboard BFF）
    layout.tsx / global-error.tsx / page.tsx
  features/          # auth、privacy、socket、streamer-dashboard、viewer-dashboard、viewer-settings、theme
  components/        # 共用 UI 與圖表容器
  hooks/             # useViewer、useWebSocket、useExtensionSync 等
  lib/
    api/             # httpClient + 各領域 API 函式與回應型別（auth/viewer/streamer/privacy…）
    server/          # server-only helper（errorResponse、backend-url、cache-control）
    utils/
  proxy.ts           # next-intl locale middleware + CSP nonce（見下）
```

## 3. 資料取得原則

- API 呼叫集中在 `lib/api`，經 `httpClient`（逾時、refresh 換發、錯誤型別）
  或 `fetchWithRefresh`；元件不直接組後端 URL，基底網址走 `lib/api/getApiUrl.ts`。
- 回應型別以 `docs/technical/api/openapi.yaml` 為基準：`lib/api/*.ts`
  已全數改用 openapi-typescript 產生的 `lib/api/openapi-types.ts`
  別名（勿手改產生檔；改 schema 後跑
  `npm --workspace frontend run generate:api-types`，CI 有 drift 檢查）；
  改欄位時後端 controller 與 OpenAPI 要一起改。
- CSP：`proxy.ts` 每請求產生 nonce，nonce + strict-dynamic 以強制
  `Content-Security-Policy` 送出並保留 report-uri 收集；
  `/auth/error` 繞過 next-intl 但仍帶 nonce。next.config 靜態版只作
  proxy 覆蓋不到路徑的底線。代價是 HTML 動態渲染無法靜態快取，
  已定案安全優先（見 `frontend/csp.js` 檔頭）。
- 認證狀態由 `features/auth/AuthContext.tsx` 管理；登入 cookie 為
  httpOnly，前端不保存 token（extension token 經 postMessage 同步）。
- 即時更新走 Socket.IO（`hooks/useWebSocket.ts`）推播與 React Query 輪詢並存：開台/關台與 channel.update 只推給已加入的頻道房間（每連線上限 50），stats-update(-batch) 推到觀眾本人房間；輪詢涵蓋未加入房間頻道的直播狀態與推播不帶的欄位。

## 4. 路由要點

- 實況主儀表板：`src/app/[locale]/dashboard/streamer/`（含 `revenue/`）
- 觀眾儀表板：`src/app/[locale]/dashboard/viewer/`（含頻道詳細頁、設定頁）
- 隱私政策：`src/app/[locale]/privacy-policy/`
- OAuth callback 與錯誤頁在 `src/app/[locale]/auth/` 與 `src/app/auth/`
