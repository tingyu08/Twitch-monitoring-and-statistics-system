# 待使用者拍板事項：工程準備與決定點（第 6 輪審查 AEY，rescore-2）

本文件集中記錄「工程已備、決定未做」的項目。每項寫明現況、已備
機制（預設行為不變）、使用者要拍板的點與切換步驟。未拍板前不要
自行切換任何一項。

## #22 CSP nonce 強制切換

- 現況：nonce + strict-dynamic 以 Report-Only 送出，強制版仍是靜態
  CSP（`'unsafe-inline'`）。三選一未定：強制 nonce 維持全站動態／
  放棄 nonce 改靜態／等 Next 免 nonce 嚴格 CSP 機制穩定（見
  `frontend/csp.js` 檔頭）。
- 已備：Report-Only 加 `report-uri /api/csp-report`，後端收集端點
  （專屬限流、簽名彙總節流、logger `CSP_REPORT` 分類；狀態碼
  204/400/413/415/429 分開回，解析壞掉不會假裝零報告）。
- 拍板點：三選一；若選強制，先看一段時間 `CSP_REPORT` log 確認
  script 類違規為零，並先手動 POST 一筆假報告確認收集有效。
- 切換步驟：`frontend/src/proxy.ts` 改送強制
  `Content-Security-Policy`（nonce 版），靜態版保留作底線；
  GA 開/關各驗一次（見 #28）。

## #28 GA 同意閘門

- 現況：有 `NEXT_PUBLIC_GA_ID` 就載入 GA，不看同意。GA 是否啟用
  本身也待確認。
- 已備：`NEXT_PUBLIC_GA_REQUIRE_CONSENT=true`（build-time）時，
  GA 等同意訊號（橫幅「接受全部」寫入 `ga_consent=granted`）才
  載入；未設時行為與現行完全相同。**預設未改變。**
- 拍板點：是否啟用 GA、是否要求同意後才載入（與 #21 連動）。
  開啟閘門的已知缺口：匿名訪客看不到橫幅、永遠不載 GA；
  「自訂設定」路徑不寫同意訊號；撤回同意不清除訊號；橫幅文案
  未提 GA。這些要在開啟前一併決定（是否需要匿名同意 UI 等）。

## #69 登入逾時預算

- 現況：前端交換逾時預設 75 秒（`AUTH_EXCHANGE_TIMEOUT_MS` 可調）。
- 已備（本批已生效，非開關）：後端登入 OAuth 總預算 35 秒
  （token 交換 + userinfo 共用 deadline），35 + DB 交易最壞約
  21 = 56 秒，一般情況下 60 秒代理也放得下。代價：OAuth 花
  35–60 秒才會成功的登入改為失敗。
- 待確認（使用者/VPS）：Vercel 函式上限、VPS 反向代理
  `proxy_read_timeout` 實際值。若代理是 60 秒，前端調高逾時
  無效；平台上限若落在 75–90 秒，調高預設會把友善導回變成
  平台錯誤頁。確認前不調高前端預設。

## #23 容器非 root

- 現況：正式映像以 root 執行。
- 已備：Dockerfile `ARG RUNTIME_USER=root`（預設不變）、可寫
  目錄（`exports`、`tmp`、`/data`）chown node、程式碼留 root
  擁有；CI 另建 `RUNTIME_USER=node` 映像驗證。
- 拍板/前置：VPS volume 權限確認（步驟見 `deploy/vps/README.md`
  「容器非 root」：查掛載、chown 1000、`-u 1000` 試寫、prisma
  試跑）。通過後在 VPS compose `build.args` 設
  `RUNTIME_USER: node` 重新部署；不要在 compose 加 `user:`
  （回滾舊映像會受影響），緊急退回用 `user: "0:0"`。

## #24 OAuth scope 拆分

- 現況：所有登入者（純觀眾也是）請求全部 6 個 scope。
- 已備：前後端清單依用途拆三組常數（streamer／bot／viewer），
  登入仍請求聯集，順序與內容不變。本批刻意不加模式開關：
  登入 URL 由前端清單產生，後端開關切不到實際登入；半套開關
  誤開會刪除並撤銷舊 token、逐人重登才恢復。
- 拍板點與切換設計：(1) 純觀眾只給 `user:read:follows`；
  (2) 實況主升級授權流程——進 streamer dashboard 時偵測缺
  streamer scope、導向 re-auth 補授權；(3) bot 專用授權——
  管理員 bot 帳號獨立 OAuth callback，`chat:read/chat:edit`
  只給 bot，一般登入移除。切換前需實測 ChatClient readOnly
  與 EventSub bits 前提。

## #21 GDPR 同意模式

- 現況：登入即寫 `consentedAt`，同意橫幅永遠不出現，`collect*`
  預設全開（opt-out）。聊天訊息、心跳、觀看時數重算已檢查
  `consentedAt`（未同意即停收）；追蹤名單同步**沒有**閘門，
  登入 30 秒後照樣收。
- 已備：後端 `CONSENT_MODE=login|explicit`（預設 `login` 不變）。
  `explicit` 時登入不寫 `consentedAt`，橫幅出現、主動接受才寫；
  橫幅改 API 優先（換帳號/自訂設定後未同意仍會再看到）。
- 拍板點：登入是否算有效同意。若切 `explicit`，還需一併決定：
  既有使用者（已自動寫入、版本同為 1，僅 `privacy_audit_logs`
  可區分主動同意）是否升版重新徵求；「自訂設定」路徑不寫
  `consentedAt`（設定頁只改 `collect*`）要不要補；追蹤同步
  閘門；`collect*` 預設是否改關；同意頁
  `[locale]/auth/viewer/consent`（已有、無連結）是否作為正式
  流程。注意切回 `login` 不是無害回滾：未同意者下次登入會被
  補寫成已同意。

## #35 部署金鑰綁 GitHub Environment

- 已備：`deploy-backend` job 宣告 `environment: vps-production`
  （避開 Vercel 可能建立的 `Production`，名稱不分大小寫）。
  GitHub 會自動建立環境，repo secrets 仍可用，不擋部署。
- 使用者後續（順序不可顛倒）：(1) 本宣告合併後，在 GitHub
  Settings → Environments → `vps-production` 新增 environment
  secret `VPS_DEPLOY_KEY`（同值）；(2) 驗證一次部署成功；
  (3) 刪除 repo secret `VPS_DEPLOY_KEY`——不刪就沒有安全收益。
  建議只限制 main 分支、不要設人工核准（每次 push 都要核准，
  等待 job 可能佔部署佇列）。只改文件的 push 也會留下部署
  紀錄（既有行為的延伸）。

## #42 前端/e2e 紅燈擋部署

- 現況：`deploy-backend` needs 不含 frontend/e2e，這是既有記錄
  決定（frontend/e2e 用 check-latest Node、新版 Node 不該擋
  部署；bundle 預算是警報非閘門；e2e 全 mock、紅燈擋合併不擋
  已合併部署）。本批**不改 needs**，改了等於替使用者推翻記錄。
- 拍板選項：(a) 維持現況；(b) 只加 `frontend`（部署等待變長、
  e2e flaky 不影響）；(c) 加 `e2e-fullstack`（真後端串接，與
  後端部署最相關，但耗時最長）；(d) 分支保護 + Vercel checks
  擋合併與前端部署。注意 Vercel 前端部署不等此 workflow：
  擋住後端反而可能出現新前端配舊後端；要擋前端須在 Vercel
  設定（Ignored Build Step / required checks），屬使用者操作。
