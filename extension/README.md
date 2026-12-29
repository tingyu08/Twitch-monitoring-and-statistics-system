# Twitch Watch Tracker（Chrome 擴充功能）

精準追蹤 Twitch 觀看時數並同步至儀表板。Manifest V3，Vite + React 19 +
TypeScript，manifest 由 `manifest.config.ts` 程式產生（`@crxjs/vite-plugin`）。

運作方式：content script 在 Twitch 頁面每 **30 秒**檢查一次（頻道可辨識、
影片播放中、分頁在前台才計），把心跳送給 background service worker；
background 累積成 session 後，以 dashboard 同步過來的 JWT 上傳到後端
`POST /api/extension/heartbeat`。切到背景分頁即停計；靜音仍計入。
token 由 dashboard 頁面經 content script 同步（`BMAD_SYNC_TOKEN`），
登出時同步清除（`BMAD_LOGOUT`）。

## 建置

後端 API 位址由建置期環境變數 `VITE_API_BASE_URL` 決定（例如
`https://your-backend.example.com`），寫在 extension 目錄的 `.env`
或建置時傳入。同一個值同時用在兩處：background service worker 的
fetch 目標，以及程式產生的 manifest 裡的 `host_permissions`——
改 host 不用改程式碼。

```bash
cd extension
npm install

# 正式建置：沒設 VITE_API_BASE_URL 會直接失敗；非 development mode
# 還要求 https 且不帶 path。產出在 extension/dist/
VITE_API_BASE_URL=https://your-backend.example.com npm run build

# 本機開發：沒設時預設 http://localhost:4000，且信任 localhost dashboard
npm run dev

npm test   # Vitest
npm run lint
```

注意：新增 host_permission 屬於權限升級，若經 Chrome Web Store 發布，
Chrome 會先停用擴充功能，直到使用者重新同意授權才恢復。

## 載入（開發者模式）

1. 先建置（或跑 `npm run dev`）。
2. 開 `chrome://extensions`，開啟右上角「開發人員模式」。
3. 「載入未封裝項目」選 `extension/dist/`。
4. 開 dashboard 登入一次，讓 token 同步進擴充功能；再開 Twitch 直播
   頁面，點工具列圖示（popup）應顯示追蹤狀態與本輪心跳次數（約每分鐘上傳後重新計算）。
5. 改程式後重新建置，再到 `chrome://extensions` 按擴充功能的重新載入；
   已開啟的 Twitch/dashboard 分頁會由 background 重新注入 content
   script，若 popup 顯示未同步，重新整理 dashboard 分頁即可。

最低 Chrome 版本 103（`AbortSignal.timeout` 需要，見 manifest 的
`minimum_chrome_version`）。

## 權限

| 權限 | 用途 |
|---|---|
| `storage` | 保存同步進來的 token、進行中 session 與待上傳清單 |
| `alarms` | 週期性重試待上傳 session（service worker 被回收後仍能醒來） |
| `scripting` | 擴充功能更新/重載後，重新注入已開啟分頁的 content script |
| host: `https://www.twitch.tv/*` | 在 Twitch 頁面偵測頻道與播放狀態 |
| host: dashboard 網域（正式版僅 `twitch-monitoring-and-statistics-sy.vercel.app`；開發版另加 `localhost:3000`） | 接收 token 同步/登出訊息 |
| host: 後端 origin（`VITE_API_BASE_URL`） | 上傳心跳（繞過 CORS） |

## 除錯

- **background log**：`chrome://extensions` → 本擴充功能 →
  「service worker」連結，console 前綴 `[Bmad BG]`（心跳計數、上傳
  成功/401/429/5xx 分類）。
- **content script log**：Twitch 分頁的 DevTools console，前綴
  `[Bmad]`（每 30 秒一筆 `Heartbeat: watching <channel>`；沒出現先查
  影片是否播放中、分頁是否在前台）。
- **popup 顯示未登入**：token 尚未同步，或憑證失效（401/403
  清 token）——開 dashboard 登入/重新同步；若剛更新擴充功能，
  重新整理 dashboard 分頁觸發重新同步。
- **popup 顯示「上次上傳未記錄」**：「目前觀看」與心跳次數是
  本機偵測結果；後端在資料收集已暫停、已關閉「每日觀看時數統計」、
  尚未同意隱私條款或系統未收錄該頻道時會收下但不記錄，popup 依
  上次上傳的回應標示原因，約每分鐘更新。
- **popup 目前觀看顯示無**：關掉所有 Twitch 分頁會立即顯示
  無；暫停播放或切到背景後心跳停送，約 90 秒後顯示無，還在
  前台播放時應顯示頻道。從未登入（無歸屬章）或已登出時不
  顯示追蹤中；憑證失效（401/403 只清 token、保留歸屬章）期間
  會同時顯示「未登入」與頻道名，心跳待重新同步後補送、尚未
  上傳。
- **心跳有送但時數沒增加**：看 background 是否 401（token 過期，等
  dashboard 重新同步後 pending 在 24 小時內、同一帳號下會自動
  補送）或 429（限流，下一週期重試）；session 會先存在
  `chrome.storage.local` 的待上傳清單，逾 24 小時、超過上限
  筆數或換帳號時仍可能被丟棄。
- **建置失敗 `VITE_API_BASE_URL is required`**：正式建置必須設定該
  變數（見「建置」）。
