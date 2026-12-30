# 待使用者拍板事項：工程準備與決定點

本文件是待拍板與已定案事項的**單一權威清單**，共 22 項，
編號沿用評分扣分項編號。每項寫明：現況、已做的工程準備（開關/env
名與預設）、需使用者決定的選項、建議值、啟用順序與風險。未標
「已定案」的機制預設不啟用或維持現行行為，未拍板前不要自行切換
任何一項；2026-12-27 使用者指示待決事項「直接修」，依各節建議
選項定案實作者，於該節標「已定案」並記錄如何改回，供事後調整。
數字與檔名以
2026-12-27 的 repo 實際內容為準，會隨後續批次變動的數字
（#19、#40）附查法、不要當固定值引用。

## 總覽

| #   | 主題                             | 類型       | 建議（待確認）                       |
| --- | -------------------------------- | ---------- | ------------------------------------ |
| 19  | 待套 migration 套用              | VPS 操作   | 11 支全套、`b150d9c2` 已部署（2026-12-30 stage4 完成） |
| 21  | GDPR 同意模式                    | 產品/法遵  | **已定案 explicit**（見該節）        |
| 22  | CSP nonce 強制切換               | 安全       | 已定案強制 nonce，靜態快取讓位       |
| 23  | 容器非 root                      | VPS 操作   | 非 root 版已部署，chown/驗證待回報   |
| 24  | OAuth scope 拆分                 | 安全/產品  | 已定案 mode 拆分，bot 需重新授權     |
| 25  | 隱私政策聯絡信箱                 | 法遵       | 定案：用已公開作者信箱（repo 已改）  |
| 26  | DB 備份機制                      | VPS 操作   | 定案：每日備份腳本已備（待 VPS 啟用，啟用後移除四個停用變數）|
| 27  | 刪帳 channels 殘留               | 產品/隱私  | 已定案：零參照清除與匿名化預設啟用；VPS 停用變數移除後才執行（#26） |
| 28  | GA 同意閘門                      | 法遵/產品  | **已定案預設啟用**（見該節）         |
| 29  | 隱私開關 10 項語意               | 產品/隱私  | **已定案全生效**（見該節）           |
| 31  | 贊助者姓名/稽核 IP 保留期限      | 隱私       | 已定案：預設 365/90 天啟用；VPS 停用變數移除後才執行（#26） |
| 32  | EXCHANGE secret 強制             | 安全       | 已定案順序，待兩邊設 secret 後開     |
| 33  | session 絕對上限                 | 安全       | 已定案：預設 30 天啟用               |
| 35  | 部署金鑰綁 GitHub Environment    | 安全/操作  | 已定案：換新金鑰遷移，待操作         |
| 37  | git 歷史中的匯出 zip             | 法遵/操作  | 已定案清除，腳本已備、待執行改寫     |
| 40  | push 後 CI 與部署確認            | 操作       | `b150d9c2` 已部署、11 支全套；CI 10/11 成功、deploy 失敗（已被 stage4 取代） |
| 42  | 前端/e2e 紅燈擋部署              | CI 政策    | 已定案：三 job 全擋部署              |
| 52  | 觀看時數單一來源                 | 資料模型   | 已定案：取較大、拆欄 migration 已套；全量重算待確認 |
| 63  | 主動告警通道                     | 可觀測性   | 已定案：預設開（log），webhook 待設 URL |
| 69  | 登入逾時預算                     | 平台確認   | 已定案：35/75 秒，代理建議 120 秒（待確認） |
| 96  | LICENSE 條款                     | 法務       | 定案 MIT 且已 push（已散布版不可撤） |
| 97  | GDPR/隱私文件宣稱與現況對齊      | 法遵/文件  | **已定案同步修訂**（見該節）         |

跨項順序提醒：#26 備份是 #27、#31 清除與日後新 migration 的前置，
備份就緒後要移除四個停用變數，#27、#31 才會執行；#19 已完成，
#40 與 #37 不再被它擋住；#37 已定案清除，改寫前須先凍結所有分支
（見各節）；#21、#22、#23、#24、#25、#28、#29 均已定案，#97 文件宣稱已同步修訂。

## #19 待套 migration 套用（VPS 操作，已完成）

- 現況：11 支已全套、目前沒有待套 migration。前 10 支於
  2026-12-29 分三段套用並部署 `80145f84`；第 11 支
  `20261228193000_collection_resume_bounds` 於 2026-12-30 以
  stage4 補套並部署 `b150d9c2`（健康）。**不要再照分段流程
  操作**：沒有待套時預檢不會中止，會直接上線、跳過 CI，並
  蓋掉回滾用的映像（見 migrations README 該節「現況」）。
  日後核對部署是否成功，看部署 log 的 `pending migrations:`
  與 VPS `~/twitch/REVISION`；health 回 200 只代表執行中映像
  自洽，部署中止時舊容器照樣回 200。用舊映像跑
  `prisma migrate status` 看不到映像之後新增的 migration
  （支數依映像版本而定），會誤報「無待套用」。已套的 11 支：
  `20261225010000_drop_redundant_indexes`、
  `20261225110000_drop_unused_indexes_add_clips_composite`、
  `20261225120000_add_refresh_token_families`、
  `20261225180000_add_watch_time_recalc_queue`、
  `20261226020000_add_db_value_check_constraints`（9 欄 CHECK）、
  `20261226030000_add_numeric_range_check_constraints`（61 欄數值範圍
  CHECK，排在前一支之後）、`20261226120000_aeq_dead_fields_phase1`
  （只加 `messageText` DEFAULT ''；死欄/死表刪除與日期型別轉換是 phase 2，
  即下方 `20261227020000_dead_fields_phase2`）、
  `20261227010000_fix_message_text_default_and_fk_guards`（修前一支
  guard 寫死 public 的漏加 DEFAULT 與 FK guard 只比 conname 的漏建，
  正式環境等同 no-op，排在前一支之後套）、
  `20261227020000_dead_fields_phase2`（死欄/死表刪除與日欄位轉
  `date`，約束總數 70→64；不可逆，已於 2026-12-29 第二段套用，
  排在前一支之後）、
  `20261227030000_watch_time_measured_estimated_split`（觀看時數
  拆欄，約束總數 64→66，見 #52；排在 phase 2 之後，套用後
  盡快換版，換版後照 migrations README 跑一次補修 UPDATE）、
  `20261228193000_collection_resume_bounds`（暫停/每日開關恢復
  界線兩欄，nullable 無回填，stage4 單獨補套、不與拆欄同批）。
- 已備：`deploy/vps/deploy_entry.sh` 不跑 migration、換版前檢查未套用
  migration 並中止；production 健康檢查比對映像內 migrations 目錄與
  `_prisma_migrations`，有未套用時 `/api/health` 回 503 並自動回滾。
  套用/復原步驟見 `backend/prisma/migrations/README.md`（含 CHECK 兩支的
  盤點查詢與 `migrate resolve` 復原、phase 2 前置盤點與套用順序、
  拆欄補修 UPDATE）。
- 待決選項（歷史選項，已全部執行完畢）：(a) 分三段加
  stage4——專用目錄分批套用（前 8 支、phase 2、拆欄、恢復
  界線），中間段手動 tar 部署對應 commit（第一段
  `19eafcc7`、第二段 `e9f1088c`、第三段固定 `80145f84`、
  stage4 `b150d9c2`）；(b) 分批套（先索引/佇列/
  family，CHECK 兩支另開離峰窗口）；(c) 延後——但延後等於
  新碼不能部署（新版入口換版前中止；VPS 若還是舊入口則
  健康檢查擋下並回滾），且新前端配舊後端的窗口繼續拉長。
  日後新增需分段的 migration 時，做法比照
  migrations README「migration 分段套用順序（三段加 stage4）」；
  不要照部署 log 的單一指令套用（掛 `~/twitch-release`
  會一次套完目錄內所有待套、跳過分段）。
- 建議：已選 (a) 並全部完成。CHECK 兩支套用前後依
  migrations README 盤點約束齊全（CHECK 兩支套完共 70 個，phase 2 後共 64 個，拆欄 migration 後共 66 個）。
- 風險：`20261225120000` 上線後舊版無 fid/gen 的 refresh token 一律
  拒絕、全員需重新登入一次；先套 CHECK、還沒換新碼的窗口內，舊碼未夾
  負時長的關台寫入可能被 CHECK 擋下，套用與換版間隔要短；回滾只換
  映像、不倒回 schema。
- 定案（2026-12-27 依使用者「直接修」指示代為定案，使用者未逐項
  選擇）：選 (a) 分三段——第一段離峰以專用目錄套完前 8 支並
  手動 tar 部署 `19eafcc7` 確認 phase 1 穩定，第二段另開
  離峰套第 9 支 phase 2 並部署 `e9f1088c`，第三段套第
  10 支觀看時數拆欄並部署固定 SHA `80145f84`，第 11 支
  恢復界線以 stage4 補套並部署 `b150d9c2`。當時的指令、順序、
  前置盤點、失敗復原與 phase 2 門檻見
  `backend/prisma/migrations/README.md`
  「migration 分段套用順序（三段加 stage4）」——當時重點：套用目錄用專用
  目錄（不要用 `~/twitch-release`，其內容是最後一次送入
  入口的 tar，照套會一次套完目錄內所有待套）、每段套前確認
  目錄含／不含該段 migration、`migrate status` 待套清單
  必須正是該段範圍、備份先行（#26；第一段後首個台北
  03:00 就執行不可逆清除，備份未就緒先設四個停用變數）、
  不與備份及 03:00 清理重疊、第一段套後逐名比對 70 個
  CHECK 且 `convalidated` 為 true（phase 2 後共 64 個、
  拆欄後共 66 個）。狀態：四段全部完成（前三段 2026-12-29、
  stage4 2026-12-30），沒有待執行的操作。事後改法：已套用，
  不能再改選其他方案，schema 不可倒回（回滾只換映像）。

## #21 GDPR 同意模式（已定案）

- 定案（2026-12-27 使用者指示直接修，依建議與辯論共識）：
  登入不算同意。`CONSENT_MODE` 預設改 `explicit`；`login` 僅保留
  緊急回滾（回滾期間補寫舊版同意，切回 explicit 自動失效，
  不會偽造明確同意）。
- 改法：同意版本升至 2，舊版（登入自動寫入）視為未明確同意，
  橫幅重新出現、收集閘門停收（心跳、聊天、觀看重算、對帳、
  追蹤清單同步整輪略過含寫入 tx 重查、已註冊者 Cheer 改匿名
  bits 照存、擴充功能心跳回 ignored paused），歷史資料不刪。
  接受全部（十項全開覆寫）、自訂確認（設定頁草稿初始全關，
  先 PATCH 完整十項再 POST 同意確認；只改開關不寫同意）、
  同意頁主動同意才寫入版本 2；版本由伺服器寫入，client 帶
  舊版本回 409。橫幅加「暫不同意」（僅本次工作階段隱藏，
  與接受同尺寸的灰色按鈕），同意完成後事件收起橫幅並立即補跑追蹤
  同步。`collect*` DB 預設維持全開（同意前閘門擋住；自訂
  草稿全關不預先勾選）。撤回不新增端點：暫停收集文案明示
  等同撤回收集同意（含追蹤清單與 Cheer）。
- 殘餘：只用擴充功能、不開網站的人會無聲停收；從未註冊者的
  Cheer 仍以實名保存（依 #31 定案，預設 365 天後清除身分）；
  未同意期間重算待辦
  被刪，重新同意後對帳可能長期誤報少量漂移（只影響 log）；
  隱私政策與同意頁只有中文。
- 使用者親手：部署前唯讀查影響人數
  `SELECT count(*) FILTER (WHERE "consentedAt" IS NOT NULL AND COALESCE("consentVersion",1) < 2) AS will_stop FROM viewers WHERE "isAnonymized" = false;`
  並在 VPS 確認後端 env 沒設 `CONSENT_MODE`（`grep -n CONSENT_MODE ~/twitch/.env`，路徑不同請替換；有設 login 會維持舊行為）。
  explicit 已隨第三段 `80145f84` 部署上線；影響人數查詢
  與 env 確認是否已做，待操作者回報，未回報前不要假設
  已完成。

## #22 CSP nonce 強制切換（已定案，2026-12-27 使用者指示直接修）

- 定案：強制 nonce + strict-dynamic，靜態 HTML 快取讓位（原三選一
  取第一案）。`proxy.ts` 每請求產生 nonce，經強制
  `Content-Security-Policy` 送出並保留 `report-uri /api/csp-report`
  收集違規；不再送 Report-Only。matcher 擴大涵蓋含點未知路徑
  （404 HTML）與 `/authors` 等一般頁面，只排除 api/auth 路徑邊界、
  `_next`、`_vercel` 與已知靜態資產副檔名。
- 靜態底線：`next.config` 靜態 CSP 保留且仍含 `'unsafe-inline'`，
  只作 proxy 覆蓋不到路徑（靜態資產、global-error 預產頁）與日後平台
  標頭優先序改變時的底線；proxy 覆蓋頁面一律 nonce 版、無 inline
  允許。拿掉底線的 unsafe-inline 在 proxy 標頭未勝出時會擋掉全站
  inline script，收益不抵風險（辯論共識）。
- 靜態快取：接受 HTML 動態渲染，`/_next/static` 資產維持
  immutable 快取。重評條件：Next 免 nonce 嚴格 CSP 機制
  （experimental.externalBrowserRuntime）穩定。
- 標頭已驗過：回應只有一份
  `Content-Security-Policy` 且為 nonce 版。日後改動 CSP 要以 curl
  重驗（Vercel 部署不等 CI，e2e 紅燈擋不住）。
- 仍待確認：GA 同意閘門已定案預設啟用（#28），
  GA script 由 layout 傳入同一 nonce 載入、子資源靠 strict-dynamic
  信任，須在設有 GA ID 且已同意狀態下確認無 CSP 違規。違規觀察看
  後端 `CSP_REPORT` log（簽名含 disposition，強制後真違規不被
  Report-Only 時期紀錄壓掉）。
- 事後可改：回退為 Report-Only 只需改 `proxy.ts` 標頭名稱與
  request header 設定，收集端點不動。

## #23 容器非 root（已定案，2026-12-27 使用者指示直接修）

- 定案：Dockerfile `ARG RUNTIME_USER=node` 預設非 root（uid 1000），
  可寫目錄（`exports`、`tmp`、`/data`）chown node、程式碼留 root
  擁有。CI docker-build 驗預設映像 uid=1000、可寫目錄可寫、程式碼
  不可寫，並驗 `RUNTIME_USER=root` 退回映像可建置。
- 防靜默降級：production 啟動前試寫狀態檔/WAL/匯出目錄，失敗就
  退出、部署健康檢查失敗並自動回滾（`utils/writable-dirs`）。
- VPS 親手清單（詳見 `deploy/vps/README.md`「容器非 root」）：
  非 root 版已隨第三段 `80145f84` 部署，部署前的時機已過；
  部署前查掛載、`chown -R 1000:1000 /data`（實際掛載點）、
  `-u 1000` 試寫，以及部署後驗 `id -u`=1000、再 chown 一次
  處理空窗期 root 檔案、實際觸發匯出確認可寫可刪，是否已做
  待操作者回報，不假裝完成（部署成功只證明啟動時可寫檢查
  通過，不證明舊檔權限已改）。緊急退回：compose `user: "0:0"` 或 build.args
  `RUNTIME_USER: root`。
- 事後可改：改回 root 預設只需改 Dockerfile ARG 預設值。

## #24 OAuth scope 拆分（已定案，2026-12-27 使用者指示直接修）

- 定案：登入依 mode 請求 scope。預設 `viewer` 只給
  `user:read:follows`；`mode=streamer` 加實況主三項
  （`channel:read:subscriptions`、`channel:manage:broadcast`、
  `bits:read`）；`mode=bot` 再加 `chat:read`，僅供聊天 bot 帳號。
  前端 `/api/auth/login?mode=` 與後端 `/auth/twitch/login?mode=`
  同步；未知 mode 退 viewer，跨站導航一律降 viewer。
- `chat:edit` 全面移除：ChatClient 改 `readOnly: true`，只監聽
  不發訊息。bot token 缺 `chat:read` 時不連線、log 指示以 bot
  帳號開 `/api/auth/login?mode=bot` 重新授權（現行 bot 授權已含
  `chat:read`，readOnly 下照常監聽；建議做一次移除 `chat:edit`，
  授權失效後則必須用 mode=bot 恢復，一般登入救不回來）。
- 不降級保護：新授權是舊 token 真子集時保留舊 token（實況主用
  預設觀眾登入不靜默失去權限；舊列含 `chat:edit` 允許縮減清掉，
  釘選 bot 缺 `chat:read` 時保留）。保留前先探測舊 token 是否
  還活著（解密、validate、必要時 refresh，合計上限 10 秒）：
  確定已死或 refresh 解不開時不保留，改用本次新 token，之後以
  `mode=streamer`（bot 用 `mode=bot`）重新授權恢復；探測無法
  判定（暫時性失敗）時照常保留。保留時新 token 等登入後
  追蹤同步用完再撤銷。
- 升級流程：首頁有實況主登入入口；`/api/auth/me` 回
  `grantedScopes`（未知為 null 不提示，沒有可用 token 為空陣列），
  實況主頁缺 scope 時顯示升級橫幅、空陣列時改顯示授權失效橫幅，
  兩者都導 `mode=streamer`（不清 cookie，取消授權原 session
  還在，成功回實況主頁）。收益同步 job 只入列有訂閱 scope 者，
  手動同步與頻道設定寫入缺 scope 先回重新授權錯誤，不反覆重試；
  這兩處的錯誤提示也直接附重新授權按鈕。觀眾首頁在缺
  `user:read:follows`（含空陣列）時顯示授權失效橫幅，導
  `/api/auth/login?reauth=1`：權限同預設 `viewer`，但不清 cookie，
  取消授權原 session 還在。
- 上線順序：原本要後端相容改動先上線、前端後生效，但含本項
  的 commit 已 push、Vercel 不等 CI，正式站可能已是新前端配
  舊後端，順序已無法照原計畫。現況做法見 migrations README
  前置清單第 3 項：先核對 Vercel 正式站部署 commit 與 bot
  聊天監聽；窗口期走過一般登入的實況主／bot 寬 token 可能
  已被縮減（收益／設定權限、bot 的 `chat:read`）。第一段
  後端上線逼全員重新登入，而第一、二段後端沒有不降級保護，
  一般登入會刪掉並撤銷寬 token——該期間 bot 只能用
  `/api/auth/login?mode=bot`、實況主只能用 `?mode=streamer`
  重新授權（網址手動貼到網址列，跨站點連結會被降成
  viewer），不可再走一般登入。第三段部署後有不降級保護，
  已縮減者再以 mode 重新授權恢復。容器非 root 的 volume
  chown 見 #23：第三段已部署，部署前 chown 與部署後驗證
  是否已做待操作者回報。
- 事後可改：mode 對應 scope 在前後端 `twitch-scopes` /
  `twitch-oauth.client` 兩處同步調整。

## #25 隱私政策聯絡信箱

- 現況（定案前）：隱私頁聯絡段原寫佔位地址
  `privacy@twitch-analytics.example.com`，寄不出去；README 已公開
  作者 Email 與 Issues/Discussions。定案後見本節末。
- 已備：換地址只需改該頁常數（或改走站內表單需新做）。
- 待決選項：(a) 換真實專用信箱；(b) 站內聯絡/請求表單（需新做，含
  防濫用與通知）；(c) 移除聯絡段——不建議，隱私請求（匯出/刪除）需要
  可達管道，且與 #97 宣稱連動。
- 建議：(a)，且確認該信箱有人定期收信；若不想公開個人信箱，用專用
  別名信箱。
- 風險：佔位地址留在正式站，隱私請求寄不到、政策宣稱與實際不符。
- 定案（2026-12-27 依使用者「直接修」指示代為定案）：選 (a)，
  用 README 已公開的作者信箱 `terryapp0815@gmail.com`，不做站內
  表單。隱私頁已改 mailto 連結（常數 `PRIVACY_CONTACT_EMAIL`，
  日後換專用別名只改一處），文案涵蓋無法登入與從未使用本服務者
  （例如贊助紀錄中的名稱），要求附 Twitch 帳號名核對身分、不寄
  密碼，不承諾回覆時限。注意曝光受眾由 README 讀者擴大到站上
  訪客與爬蟲。狀態：repo 已改並已 push，正式站部署 commit
  待核對；需使用者親手寄一封測試信確認收得到。

## #26 DB 備份機制

- 現況：定案後 repo 已備備份腳本與 cron 範例（見本節末），但
  每日備份未啟用、還原未演練，文件不假裝已有備份
  （`PROJECT-STATUS.md` 資料安全表維持 ⚠️）。歷史上 GitHub
  Actions 每日備份與 Turso PITR 已隨遷移失效，不可再引用。
- 停用變數：備份未就緒時，為擋住 #27、#31 的不可逆清除，
  VPS `~/twitch/.env` 要設著四行：
  `CHEER_IDENTITY_RETENTION_DAYS=36500`、
  `PRIVACY_AUDIT_IP_RETENTION_DAYS=36500`、
  `ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS=false`、
  `ACCOUNT_DELETION_ANONYMIZE_CHANNELS=false`。備份仍未啟用，
  這四行目前應仍在（repo 看不到 VPS，以容器 `printenv` 為準）。
  **備份啟用並演練通過後必須移除並重建容器**，漏做的話清除
  一直不執行、也不會報錯；步驟見 `deploy/vps/README.md`
  「DB 備份與還原」啟用清單第 6 步。
- 已備：`deploy/vps/backup.sh`、`backup.cron.example` 與
  `deploy/vps/README.md` 啟用清單、還原演練步驟。
- 待決選項：(a) VPS cron 每日 `pg_dump` + 保留份數 + 異地複本；
  (b) 託管/物件儲存備份；(c) 維持手動（只在 migration 前備份）。
- 建議：(a) 起步並實際還原演練一次——「沒有演練過的備份不要當成可用
  備份」；備份不要只放同一台 VPS。
- 風險：#19 migration、#31 不可逆清除都以備份為前置；無備份時 DB 損壞
  即資料全失。
- 定案（2026-12-27 依使用者「直接修」指示代為定案）：選 (a)。
  repo 已備 `deploy/vps/backup.sh`（每日 `pg_dump -Fc`、目錄檢查
  加整檔讀取驗證、保留 14 份只修剪 `~/backups/auto/`、異地複本
  掛勾、DB 名取自 `.env` 的 `DATABASE_URL` 跟隨真還原切換）與
  `deploy/vps/backup.cron.example`（台北 01:45，data-retention
  刪除前先備份），shell 測試進 CI `deploy-scripts` job。狀態：
  腳本已備，**未啟用、未演練**，資料安全表維持 ⚠️；啟用與還原
  演練需使用者在 VPS 親手做（清單見 `deploy/vps/README.md`
  「DB 備份與還原」），備份失敗目前無主動通知。啟用後隱私頁應補
  「刪除後備份最多保留 N 天」；還原後備份時間點之後的刪帳請求
  會消失，須從舊 DB 補回。

## #27 刪帳 channels 殘留

- **已定案（2026-12-27）**：選項 (2) 零參照清除預設啟用。
  `ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS` 未設即啟用，設 `false` 關閉；
  data-retention 每日只刪 streamerId IS NULL、external、已停用、且全部
  關聯零參照的 channel 列（不 cascade 刪任何歷史）。
- **追加定案（2026-12-27 依使用者「直接修」指示）**：選項 (3)
  匿名化識別欄位採納，`ACCOUNT_DELETION_ANONYMIZE_CHANNELS`
  未設即啟用、設 `false` 關閉（只停止後續處理，不還原已匿名化
  者）。streamerId IS NULL + external 即刪帳標記（頻道建立路徑
  都必帶 streamerId、只有刪帳設 null），不加欄位、既有殘留列
  自動涵蓋。仍有活躍追蹤者時比照公開外部頻道顯示與監控（立刻
  切斷會被下一輪追蹤同步重建、個資反而更多）；追蹤者失聯（無
  active token 且帳號逾 90 天未更新）不計、刪其追蹤列。無追蹤
  後停監控關場次，逐頻道鎖列重驗後匿名化：頻道名與摘要名改
  「已刪除頻道」、twitchChannelId 改 `DELETED_CHANNEL_<id>`、
  清網址/直播快取、場次 title/twitchStreamId 清 null、刪觀眾
  側影片/剪輯列；統計以 channel id 連結保留。**不可逆**：重新
  登入建新頻道列、不接回舊統計；其他觀眾歷史名稱一併變佔位。
  刪帳當晚頻道通常還在監控中，最遲約 2 天內處理（失聯追蹤者
  須滿 90 天才釋放）。殘餘：開台時間/觀眾數仍可與公開追蹤網站
  比對；他人聊天內容、備份、log、已產生的匯出檔可能含舊名；
  新追蹤者仍可以公開資料重建頻道列。部署前請先啟用 DB 備份
  （見 #26），或先在 VPS 設 `false` 待備份就緒再開啟；上線前
  唯讀核對 `SELECT source, "isMonitored", count(*) FROM channels
  WHERE "streamerId" IS NULL GROUP BY 1, 2;` 總數應與已匿名化
  帳號數同量級，差距明顯先不要啟用。
- VPS 現況：備份未啟用（#26），上述兩個變數目前應仍設為
  `false`，設著期間零參照清除與匿名化都不執行。備份啟用並
  演練通過後移除兩行、重建容器才照預設執行，步驟見 #26。
- 改回：VPS `.env` 設 `ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS=false`
  並重建容器；匿名化同理設 `ACCOUNT_DELETION_ANONYMIZE_CHANNELS=false`
  （已匿名化者無法還原）。

## #28 GA 同意閘門（已定案）

- 定案：閘門預設啟用。`NEXT_PUBLIC_GA_REQUIRE_CONSENT` 未設即
  要求同意，設 `false` 才退回「設了 GA_ID 就載入」（不建議）。
  匿名訪客無同意 UI、不載入 GA，不新增匿名橫幅。
- 改法：橫幅「接受全部」文案點名 Google Analytics 並一併授權；
  自訂隱私選擇不授權 GA（不同目的），設定頁另設 GA 開關
  （僅 build 有 `NEXT_PUBLIC_GA_ID` 時顯示，預設關）；關閉時
  移除同意訊號、設 `ga-disable-<ID>`、刪 `_ga*` cookie，
  立即停用不必等下次載入。暫停收集不連動 GA。登出清
  localStorage，重新登入後 GA 維持不載入，避免共用電腦沿用
  前一人的同意。隱私政策 Cookie 段同步修訂。
- 使用者親手：Vercel Environment Variables 確認
  `NEXT_PUBLIC_GA_REQUIRE_CONSENT` 不是 `false`、確認是否有
  `NEXT_PUBLIC_GA_ID`；改過要重新部署。

## #29 隱私開關 10 項語意（已定案）

- 定案：10 項全生效。每日觀看時數、聊天訊息是收集開關（停收
  新資料，既有統計仍可查看）；其餘 8 項是顯示開關（衍生資料
  無獨立收集表，語意為「不再顯示」，不宣稱不再計算）。
- 改法（每份資料只歸一個開關，雷達只由雷達開關控制）：
  每日觀看趨勢關閉遮逐日 watchHours 並隱藏趨勢圖；月度聚合
  遮最活躍月份；互動統計遮訂閱/Cheer/贈訂/Raid/bits（含每日
  與 lifetime）並隱藏互動分佈圖與聊天占比；互動頻率遮每場
  平均、最活躍日期、留言趨勢與逐日留言數；徽章回空清單；
  足跡整包遮罩（保留頻道名與 404、不觸發彙總，優先於其他
  足跡卡）並顯示停用提示；排名遮百分位、隱藏排名卡，且不
  納入排名母體（排除條件在算 PERCENT_RANK 的層、LEFT JOIN
  回全頻道使百分位為 NULL；每日 job 另挑已存百分位與排名
  規則不一致的頻道補重算）；雷達六項遮罩並隱藏雷達卡。
  排名母體不足兩人（無統計列、或未關閉排名者只剩一人）時
  百分位留空值並隱藏排名卡，不顯示「前百分之百」假排名；
  全員同分時百分位同為零屬同名次語意，維持顯示。
  後端在快取外複製後遮罩（不污染快取參照），回應加
  `hiddenSections`（合約 required，遮罩值 0/[]/null 為佔位、合約
  已註明），前端只看 hiddenSections 隱藏；BFF 放最外層。
  切換成功後前端移除 channel-detail 快取，不閃舊資料。
  足跡隱藏卡不進格線、存檔依 id 併回，版面不遺失。匯出不
  遮罩（存取權：DB 有存就給），匯出 README 已註明；排名
  關閉者與母體不足兩人者下次重算後百分位本來就是空值。
- 使用者親手（選配，唯讀）：查已存 false 的顯示開關人數，
  上線後這些人的畫面會依開關隱藏（可自行改回）：
  `SELECT count(*) FROM viewer_privacy_consents WHERE NOT ("collectWatchTimeDistribution" AND "collectMonthlyAggregates" AND "collectInteractions" AND "collectInteractionFrequency" AND "collectBadgeProgress" AND "collectFootprintData" AND "collectRankings" AND "collectRadarAnalysis");`

## #31 贊助者姓名 / 稽核 IP 保留期限

- **已定案（2026-12-27）**：預設啟用，cheer 贊助者身分 365 天、
  稽核 IP/User-Agent 90 天。`CHEER_IDENTITY_RETENTION_DAYS` 未設=365、
  `PRIVACY_AUDIT_IP_RETENTION_DAYS` 未設=90（1–36500 整數，設 0 停用，
  schema 內轉停用）；data-retention 每日步驟四段獨立執行（cheer 身分、稽核
  IP、孤兒頻道清除、刪帳頻道匿名化），log 印實際
  生效設定與處理筆數。隱私政策頁已同步揭露兩個期限。
- 清除內容：過期 cheer 明細清 twitchUserId/userName 並標匿名（bits 與
  列保留）；過期稽核列清 ipAddress/userAgent（action/timestamp
  保留）。Top 贊助者排行只計所選期間（頁面 7/30/90 天，API 上限
  365 天），預設保留 365 天時不受清除影響；保留天數設得比所選
  期間短，排行才會少計已清除身分的贊助。清除不可逆，部署後第一個台北
  03:00 的 data-retention 即生效；部署前請先備份 DB，想先看影響筆數：
  `SELECT count(*) FROM cheer_events WHERE "cheeredAt" < now() - interval '365 days' AND
("twitchUserId" IS NOT NULL OR "userName" IS NOT NULL)`，稽核同理換表與欄位。
- VPS 現況：備份未啟用（#26），上述兩個天數目前應仍設為
  `36500`，設著期間等於不清除，隱私政策頁寫的 365/90 天
  尚未落實。備份啟用並演練通過後移除兩行、重建容器才照預設
  執行，步驟見 #26。
- 改回：VPS `.env` 設天數或 0 停用。回滾陷阱：舊版 schema 下限為 1，
  `.env` 寫 0 再回滾舊版容器會起不來；本版穩定前要停用改設 `36500`
  （兩版都合法），穩定後才用 0。

## #32 EXCHANGE_CLIENT_IP_SECRET 未設限流共用一桶

- **已定案（2026-12-27）**：啟用順序定案，程式預設**不**改強制
  （`EXCHANGE_CLIENT_IP_SECRET_REQUIRED` 預設 false）。理由：預設強制
  會弄紅 CI 映像 smoke 與全端 e2e（production 且無 secret）、遮住
  migration 預檢診斷、舊入口腳本下可能換版後才崩，且證明不了 Vercel
  端已設同值。新安裝範本 `deploy/vps/.env.example` 已把 secret 與
  `REQUIRED=true` 成對列出（兩行皆註解，取消註解才生效；
  secret 佔位值含 placeholder 字樣，取消註解照抄會被擋）。
- 已備驗證 log：有 secret 時首次驗簽成功記一次 info「驗證已生效」；
  缺 header 或簽章不符節流 warn（每小時至多一筆，附累計數，不印
  IP/簽章）。REQUIRED=true 時 production 未設 secret 啟動 fail-fast
  （env-schema `validateEnv`，換版前預檢就會擋）。
- 待使用者操作（順序不可顛倒）：(1) `openssl rand -hex 32` 產生密鑰，
  Vercel Production 設 `EXCHANGE_CLIENT_IP_SECRET` 並重新部署前端；
  (2) VPS `.env` 設同值（先不設 REQUIRED），部署後端；
  (3) 登入一次，確認後端 log 出現驗簽生效 info；
  (4) VPS `.env` 加 `EXCHANGE_CLIENT_IP_SECRET_REQUIRED=true` 並重建容器。
- 風險：回滾用同一份 .env，順序錯可能連舊版都起不來；兩邊值不同
  期間限流退回共用桶，靠 warn 累計數分辨缺 header 與簽章不符。

## #33 session 絕對上限

- **已定案（2026-12-27）**：預設 30 天啟用。`SESSION_ABSOLUTE_MAX_DAYS`
  未設=30（1–3650 整數，設 0 停用，schema 內轉停用）；refresh family
  自登入起超過上限不可再換發，正常到期回 invalid 不誤判盜用。
- 影響：family 表新建未回填，啟用當下無人超齡，最早 30 天後才有人
  碰到上限，不需公告。擴充功能 token 效期 7 天且不綁 family，
  最多可再活 7 天。
- 改回：VPS `.env` 設天數或 0 停用；本版穩定前要停用改設 `3650`
  （舊版 schema 下限為 1，寫 0 回滾會起不來）。

## #35 部署金鑰綁 GitHub Environment

- **已定案（2026-12-27）**：換新金鑰對遷移（不沿用舊值——GitHub 不
  顯示舊值，且舊鑰匙曾對所有 workflow 開放）。`deploy-backend` 已宣告
  `environment: vps-production`（避開 Vercel 可能建立的 `Production`，
  名稱不分大小寫）；環境只限制 main 分支、不要設人工核准（每次 push
  都要核准，等待 job 可能佔部署佇列）。CI 另有 `deploy-key-scope-check`
  job（不宣告 environment、只在 main 跑）：repo/organization secret
  仍有 `VPS_DEPLOY_KEY` 就警告，遷移完成後自動安靜，日後有人加回
  也會再警告。
- 待使用者操作（順序不可顛倒）：(1) VPS 產生新金鑰對，公鑰加進
  `authorized_keys`（保留 `restrict,command=…` 前綴，舊公鑰先留）；
  (2) GitHub Settings → Environments → `vps-production` 限制只允許
  main、不設核准者，新增 environment secret `VPS_DEPLOY_KEY`（新私鑰）；
  (3) 刪除 repo secret `VPS_DEPLOY_KEY`——不刪就沒有安全收益，且 repo
  secret 在時部署成功證明不了遷移（會被當備援）；
  (4) 離峰手動觸發 CI（workflow_dispatch），確認「Deploy to VPS」步驟
  是 success（上次部署成功時，只改文件的 push 會略過該步驟、job 仍綠，
  不算驗證；上次部署失敗或結論不明時則會直接嘗試部署）；
  (5) VPS 移除舊公鑰。
- 風險：先刪 repo secret 再建 environment secret，部署會因缺金鑰失敗；
  只改文件的 push 也會留下部署紀錄（既有行為的延伸）。

## #37 git 歷史中的匯出 zip

- 現況：`backend/exports/` 下兩個 viewer 匯出 zip
  （`viewer-data-export-33a406f3-2025-12-17T07-32-20-281Z.zip` 6,202
  bytes、`...T07-48-28-731Z.zip` 6,204 bytes）自 commit `620c1efd`
  （2025-12-17）起在公開 GitHub repo 歷史中；階段 BJ（`975d222d`）已從
  HEAD 版控移除且**未打開檢視內容**，無法確認是否真為個資。
- 已備：HEAD 已無此二檔（`git ls-files backend/exports/` 為空）。
- 定案（2026-12-27）：不打開內容、視為疑似個資直接清除歷史，
  不再等內容性質確認——清除與否不取決於內容，拖延只延長公開
  時間。清除腳本 `scripts/purge-export-zips-from-history.sh`
  （dry-run 檢查、改寫、逐項驗證後印 force-push 指令，本身不
  push）與操作指南 `docs/guides/export-zip-history-purge.md`
  （執行前清單、fork/cache 檢查、GitHub Support 申請範本、
  通報評估空白範本）已備；CI format job 已加匯出檔守衛、
  `.gitignore` 已忽略匯出檔名。
- 待使用者執行：**歷史尚未改寫，檔案仍公開。** 前置的 #19
  已完成；凍結所有分支後，依指南
  執行改寫與 force-push
  （會再觸發一次部署），並完成 fork/cache 清理與通報
  評估（評估不要等清除完成，知悉時點可能早於執行日；填好的
  評估勿放公開 repo）。
- 風險：force-push 改寫公開歷史，fork、既有 clone 與快取中的
  副本清不掉，GitHub 清除物件前舊 SHA 仍可能直連；本機舊
  clone/worktree 誤推會把匯出檔帶回遠端，改寫後須全部刪除
  重新 clone。

## #40 push 後 CI 與部署確認

- 現況：11 支 migration 已全套、`b150d9c2` 已部署
  正式環境（2026-12-30，見 #19）。本地若領先 origin/main（以
  `git rev-list --count origin/main..HEAD` 當下結果為準，
  非 0 時那些 commit 尚未 push、無 CI 結果，不要引用固定
  數字）；是否 push 依使用者當次指示，不要自行 push。
  push main 會觸發 CI，`deploy-backend` 在 needs 全綠時部署
  後端到 VPS（backend/ 文件與 root package.json 變更也會
  觸發後端重部署）；CI 與 deploy-backend 結果以 GitHub
  Actions 當下紀錄為準。
- CI 結果：`b150d9c2` 的 CI run `52547673659` 共 11 個 job，
  10 個 success，唯一 failure 是 `deploy-backend` 的 Deploy
  to VPS（當時第 11 支尚未套用；其後 stage4 補套並手動部署
  健康，該失敗已被取代，不要宣稱該 run 全綠）。其後 push
  直接查 GitHub Actions 該 commit 的 run。
- 待確認：VPS `.env` 與 env-schema 新增 strict 欄位是否相容
  （非法值會 fail-fast 中止部署）、deploy_entry.sh 是否需人工重裝
  （CI 不會自動更新入口）。health 回 200 不可單獨當部署成功證據
  （部署中止時舊容器仍回 200）。
- 建議順序：先查 CI run 結果；日後若 deploy 因 pending migration
  中止，依 `deploy/vps/README.md`「未套用 migration 會中止部署」
  套用後重新部署；確認 REVISION 更新與 health 正常後，
  再進行 #35 的 environment secret 遷移。
- 風險：migration 未套先部署，新版入口換版前中止（舊入口則健康
  檢查擋下並回滾）；env 非法值會讓新版起不來。
- 已記錄結果（2026-12-27，來源為當時 CI 監看紀錄；本機 `gh`
  未登入、未連網複查 run 細節）：
  - push `74a41270`（243 commit）：CI run `51971205890` failure
    ——format、backend、frontend 失敗；deploy-scripts、audit、
    extension、docker-build、e2e、e2e-fullstack 成功；
    deploy-backend skipped。quality-extras run `51971205831`
    mutation 成功、visual 失敗（已知未完成：缺 baseline）；
    e2e-nightly run `51971205957` firefox+webkit 成功。
  - 修復 `496aae16` push 後：CI run `51978999271` 除 backend
    8 支 pg 測試外全綠，deploy-backend skipped（needs 未滿足）；
    quality-extras mutation 綠、visual 紅（同上，缺 baseline）。
    8 支 pg 修復在本地 commit `9b43ce3a`，當時未 push
    （其後已隨 push 進 origin/main，見下）。
  - 兩次 push 後端都未部署，但 Vercel 不等 CI，正式站可能是
    新前端配舊後端（新前端回應形狀檢查會拒收不符的舊格式）。
    下次 push 後確認清單第一項：比對 Vercel 部署 commit 與
    VPS `~/twitch/REVISION`；其後依序查 CI 全綠、deploy-backend
    是否被待套 migration 中止（#19）、health 與登入抽測。
  - mutation 兩次綠燈是當時門檻 70、2 個模組；現行門檻已提高
    （其後已隨 push 進 origin/main），不涵蓋現行門檻，待 CI
    證明（以 Actions 當下紀錄為準）。
  - 其後 2026-12-27 又 push 三次，10 支 migration 與上述修復
    均已進 origin/main，記錄至 `3fa932fe` 該版 ci.yml 測試
    job 全綠、`deploy-backend` 被待套 migration 守衛擋下
    （與 `PROJECT-STATUS.md` 一致）；其後本地未 push 的
    commit 無 CI 結果，下次 push 後以 GitHub Actions 為準，
    不要引用上方兩次的結果推論現況。
  - 其後 2026-12-29 前三段已套用、`80145f84` 已部署正式
    環境，同日第 11 支隨 push 進 origin/main；2026-12-30 以
    stage4 補套第 11 支並部署 `b150d9c2`；該 commit 的 CI
    run `52547673659` 為 10/11 success、deploy-backend
    failure（已被 stage4 取代）。
  - 狀態：紀錄已文件化；11 支已全套並部署。

## #42 前端/e2e 紅燈擋部署

- **已定案（2026-12-27）**：`deploy-backend` needs 加入 `frontend`、
  `e2e`、`e2e-fullstack` 三 job，紅燈擋後端部署（原建議 (b) 只加
  frontend，定案擴大為三者全擋以結案本項）。三 job 已移除
  `check-latest`，新版 Node 不擋部署（extension 與 e2e-nightly 保留
  check-latest 提早預警）；bundle 預算隨 frontend 成為閘門。
- 代價與殘餘：部署等待變長（e2e-fullstack 最長）、e2e flaky 需
  re-run failed jobs；Vercel 前端部署不等此 workflow，擋後端反而
  加大新前端配舊後端的窗口——擋前端部署要在 Vercel 設定（Ignored
  Build Step / required checks），屬使用者操作，未做。不設 bypass；
  真緊急時走 `deploy/vps/README.md` 手動 tar 路徑。若日後 flaky 常擋
  部署，第一個移出的應是 mock e2e，保留 frontend 與 e2e-fullstack。
- 三 job 已隨 `3fa932fe` 的 push 在 main 上綠過（deploy needs
  全綠才跑到 migration 守衛）；之後 push 若紅燈，後端部署
  會被擋住。

## #52 觀看時數單一來源（已定案 2026-12-27）

- 定案（使用者指示直接修，依方案文件建議選項；事後可改）：
  (1) 同日有效值取較大 `MAX(measured, estimated)`，實測不蓋推算、
  推算不被實測列擋下；(2) 歷史總數下降只走受控全量重算，日常
  增量只升不降（聊天重算下修同步精確覆寫為既有例外，明寫於
  方案文件）；(3) 舊列回填：`extension` 歸 measured、其餘歸
  estimated（`source` 後加、早期列全標 chat 且可能有秒數，不可
  假設 chat 列為 0），`source` 改導出標示（有實測 extension、
  已推算 message、建列未重算 chat）；(4) 清訊息維持保留推算
  時數；(5) 多頻道各計；(6) 足跡總時數卡標示「可能含依聊天
  訊息推估的時數」（來源比例未做）。
- 已實作：daily 新增 `measuredWatchSeconds` /
  `estimatedWatchSeconds`（migration
  `20261227030000_watch_time_measured_estimated_split`，含回填與
  兩欄非負 CHECK；刻意不加等式 CHECK——舊映像回滾只寫
  `watchSeconds` 會撞約束丟心跳，等新版穩定後後續 migration
  再加）；心跳只累加 measured、每日上限只算實測（推算不佔
  額度）；聊天重算只更新 estimated；舊碼在 migration 後寫的
  不一致列寫入時正規化；對帳 job 加拆欄不一致筆數（不計入
  drift）；匯出加兩欄。lifetime/summary 維持增量同步、讀取面
  GREATEST 未拿掉（B-3 未完成：先離峰跑受控全量重算
  `db:recompute:lifetime-stats --confirm-full-recompute` 清歷史
  偏高、對帳偏高歸零後，再拿掉 GREATEST）。
- 需使用者操作：拆欄 migration 已套、第三段已部署；補修
  UPDATE（清舊碼寫的不一致列，見
  `backend/prisma/migrations/README.md`）與離峰全量重算
  是否已跑待確認（總數可能下降，跑前先看對帳 log 偏高規模）。
- 改回方式：合併規則改實測優先需改心跳/重算寫入與有效值導出
  並重算歷史，屬新決策，不要只改文件。

## #63 主動告警通道（已定案 2026-12-27）

- 定案（使用者指示直接修）：告警**預設啟用**，log 通道永遠開；
  webhook 通道待使用者設 URL（未設時告警只寫 log、沒有人收到
  通知，啟動 log 會明說——這是殘餘，不是已完成對外告警）。
  門檻維持建議值：每 5 分鐘評估、同 key 冷卻 1 小時、job 連續
  失敗 3 輪告警（每日 job 1 輪、有補跑的每日 job 維持 3）、
  JOB_STUCK 立即 critical、佇列門檻與 admin performance 路由
  共用（失敗率另要求失敗數至少 3，避免小樣本每小時重報）。
- 已實作：`ALERT_ENABLED` 未設（或空字串）= 開，明寫 `false`
  才關；`ALERT_WEBHOOK_URL` 在 env-schema 驗證合法 https，
  部署換版前預檢就擋下寫錯的 URL（不再啟動後才崩）；webhook
  payload 截斷至 Discord 2000 字元上限內（同時帶 Discord
  `content`、Slack `text` 與通用 `alerts`，不跟隨轉址、
  10 秒逾時）。
- 需使用者操作（VPS `.env`，精確清單）：
  1. 建一個 Discord 或 Slack incoming webhook（或自架 https
     接收端），把 URL 設為 `ALERT_WEBHOOK_URL=<https URL>`
     （含 token，勿進版控/log）。不設則維持只有 log。
  2. 選用調整：`ALERT_EVALUATION_INTERVAL_MS`（預設 300000）、
     `ALERT_COOLDOWN_MS`（預設 3600000）、
     `ALERT_JOB_CONSECUTIVE_FAILURES`（預設 3）；要關告警設
     `ALERT_ENABLED=false`。
  3. 另設外部 uptime 檢查（打 `/api/health`）——程序本身掛掉
     時發不出告警，外部監控無法由程式代設。
- 風險：門檻太敏感會告警疲勞（冷卻 1 小時緩解）；webhook
  送出失敗下輪重送、log 通道會一併重印。每日 job 失敗訊號
  留到隔天那輪，冷卻 1 小時等於一天重報約 24 次，接 webhook
  時可調高 `ALERT_COOLDOWN_MS`；job 狀態只在記憶體，重啟/
  部署後未處理的失敗告警會消失；告警只報失敗、不報「刪太
  多」——保留清理與孤兒清除部署後第一個台北 03:00 執行，
  要人工看 data-retention log 筆數；備份失敗不在告警範圍
  （#26）。webhook 建議首次部署前設好，否則首日失敗只在 log。

## #69 登入逾時預算（已定案 2026-12-27）

- 定案值（使用者指示直接修）：後端登入 OAuth 總預算 35 秒、
  前端交換逾時預設 75 秒維持不變（35 + 舊 token 存活探測
  上限 10 + token 交易最壞約 21 = 66 秒 < 75 秒，守衛測試
  鎖住；66 秒是一般情況，upsert 等連線/鎖的極端情況可再
  疊加）。程式不寫死 Vercel
  `maxDuration`（超過方案上限可能部署失敗，寫小又低於 75 秒）。
- 需使用者確認/設定（精確清單）：
  1. Vercel 函式上限（只有登入 callback 走函式）：在 Vercel
     專案 Settings → Functions 查實際上限/Fluid 設定，確認
     >= 90 秒；若上限 < 75 秒，先調高方案/函式設定或把
     `AUTH_EXCHANGE_TIMEOUT_MS`（Vercel server-only env）調到
     上限以內，不要讓平台先切斷。
  2. VPS 反向代理：先查實際代理種類與現值（nginx
     `proxy_read_timeout` / Caddy / Cloudflare 等），建議
     `proxy_read_timeout 120s;`（涵蓋串流設定前端 90 秒；
     該值算兩次讀取間隔、非總時長，匯出 180 秒不必設到
     180）。若前面有 Cloudflare 代理，另有其自身逾時上限
     需一併確認。
  3. rewrite 路徑（收益查詢 25 秒、串流設定 90 秒、匯出 zip
     下載 180 秒）不走函式 `maxDuration`，受 Vercel 外部轉發
     逾時與 VPS 代理逾時限制，查法同上；代理設 120 秒後
     串流設定 90 秒放得下，匯出靠讀取間隔不超限。
- 風險：逾時鏈任一層先切斷，友善錯誤文案就看不到；調高前端
  逾時前必須先完成上面兩項確認。

## #96 LICENSE 條款

- 現況（定案前）：repo 無 `LICENSE` 檔，README 授權段標示待確認、
  不宣稱條款。定案後見本節末。
- 已備：`LICENSE` 檔與各 `package.json` license 欄位已補。
- 待決選項：(a) MIT（寬鬆、允許商用再散布）；(b) Apache-2.0（多專利
  授權條款）；(c) 保留所有權利（公開可看、不可再利用，README 明示）；
  (d) 其他（GPL 等 copyleft）。
- 建議：依公開意圖選——想讓人自由使用選 (a)/(b)，只想展示作品選 (c)
  並明示；未選前維持不宣稱。
- 風險：公開 repo 無 LICENSE 時預設為版權保留，他人使用權利不明；
  選了寬鬆條款後對已散布版本不可撤回。相依套件各自的授權不受本項
  影響。
- 定案（2026-12-27 依使用者「直接修」指示代為定案）：選 (a) MIT。
  依據：README 自 2025-12-09 首版即宣稱 MIT License，2026-12-25
  才因無 LICENSE 檔被審查改為不宣稱；補檔是恢復作者公開約一年
  的宣稱，保留權利反而是收回既有宣稱。已新增 `LICENSE`（標準
  英文全文，Copyright (c) 2025-2026 Terry Lin (tingyu08)）、
  四個 `package.json` 與 `package-lock.json` 同步 `license: MIT`、
  README 授權段改回 MIT 並註明不涵蓋 Twitch 商標與相依套件。
  狀態：已 push 至 origin/main，**已散布版本適用 MIT、不可
  撤回**；日後若改選其他條款，只影響之後的版本。

## #97 GDPR/隱私文件宣稱與現況對齊（已定案）

- 定案：文案與功能同步修訂（#21/#28/#29 已實作後一次對齊）。
- 改法：README 功能表、同意紀錄與 GA 段、PROJECT-STATUS
  待使用者事項、隱私政策（觀看統計、控制權、Cookie 三段）、
  同意頁文案、兩份 `.env.example`（前端重複列已去重）、
  設定頁開關文案（收集/顯示語意、不存在的時段分佈與年度
  總時數敘述已移除）全部改與現況一致。功能表 2.5 的 ✅
  現在與實作相符（明確同意、10 開關全生效、GA 閘門預設開）。
- 殘餘（未假裝完成）：隱私政策聯絡信箱已依 #25 定案改為
  README 已公開作者信箱（mailto，常數一處可換專用別名），
  已 push，正式站部署 commit 待核對。
- 使用者親手：上線後寄一封測試信確認收得到、有人定期收信
  （見 #25）；日後若換專用別名，改常數一處並同步 #25。
