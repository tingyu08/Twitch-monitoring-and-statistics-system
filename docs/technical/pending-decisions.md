# 待使用者拍板事項：工程準備與決定點

本文件是「工程已備、決定未做」事項的**單一權威清單**，共 22 項，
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
| 19  | 待套 migration 套用              | VPS 操作   | 定案：分三段，前 8 支、phase 2、拆欄（待親手執行） |
| 21  | GDPR 同意模式                    | 產品/法遵  | 先決定登入是否算同意                 |
| 22  | CSP nonce 強制切換               | 安全       | 先看 CSP_REPORT 違規再三選一         |
| 23  | 容器非 root                      | VPS 操作   | volume 確認通過後切 node             |
| 24  | OAuth scope 拆分                 | 安全/產品  | bot 專用授權 + 觀眾最小 scope        |
| 25  | 隱私政策聯絡信箱                 | 法遵       | 定案：用已公開作者信箱（repo 已改）  |
| 26  | DB 備份機制                      | VPS 操作   | 定案：每日備份腳本已備（待 VPS 啟用）|
| 27  | 刪帳 channels 殘留               | 產品/隱私  | 已定案：零參照清除預設啟用           |
| 28  | GA 同意閘門                      | 法遵/產品  | 啟用 GA 前先開閘門並補缺口           |
| 29  | 隱私開關 10 項語意               | 產品/隱私  | 逐項定語意，前端先加隱藏欄位         |
| 31  | 贊助者姓名/稽核 IP 保留期限      | 隱私       | 已定案：預設 365/90 天啟用           |
| 32  | EXCHANGE secret 強制             | 安全       | 已定案順序，待兩邊設 secret 後開     |
| 33  | session 絕對上限                 | 安全       | 已定案：預設 30 天啟用               |
| 35  | 部署金鑰綁 GitHub Environment    | 安全/操作  | 已定案：換新金鑰遷移，待操作         |
| 37  | git 歷史中的匯出 zip             | 法遵/操作  | 先確認內容性質再決定是否改寫歷史     |
| 40  | push 後 CI 與部署確認            | 操作       | 兩次 push 結果已記錄，下次 push 再查 |
| 42  | 前端/e2e 紅燈擋部署              | CI 政策    | 已定案：三 job 全擋部署              |
| 52  | 觀看時數單一來源                 | 資料模型   | 已定案：取較大、拆欄已實作（待套 migration） |
| 63  | 主動告警通道                     | 可觀測性   | 已定案：預設開（log），webhook 待設 URL |
| 69  | 登入逾時預算                     | 平台確認   | 已定案：35/75 秒，代理建議 120 秒（待確認） |
| 96  | LICENSE 條款                     | 法務       | 定案：MIT（push 後不可撤回）         |
| 97  | GDPR/隱私文件宣稱與現況對齊      | 法遵/文件  | 文案先誠實標示，拍板後同步修訂       |

跨項順序提醒：#26 備份是 #19、#31 的前置；#19 套用是 #40 部署確認的
前置；#37 若要改寫歷史，應與後續 push 時機一併規劃（見各節）；
#21、#28、#29、#25 拍板後要同步 #97 的文件宣稱。

## #19 待套 migration 套用（VPS 操作）

- 現況：`PROJECT-STATUS.md`（2026-12-27）列 10 支近期 migration 是否已在
  VPS 套用待確認。前 7 支已隨審查 commit push 至 origin/main
  （#40），但 CI/部署結果未確認前，不可假設已送上 VPS；
  第 8、9、10 支（`20261227010000`、`20261227020000`、
  `20261227030000`）只在未 push 的本地 commit 裡。是否已套以
  部署 log 的 `pending migrations:` 與 VPS `~/twitch/REVISION`
  為準；health 回 200 只代表執行中映像自洽，部署中止時舊容器
  照樣回 200。注意：用舊映像跑 `prisma migrate status` 看不到
  映像之後新增的 migration（支數依映像版本而定），會誤報
  「無待套用」：
  `20261225010000_drop_redundant_indexes`、
  `20261225110000_drop_unused_indexes_add_clips_composite`、
  `20261225120000_add_refresh_token_families`、
  `20261225180000_add_watch_time_recalc_queue`、
  `20261226020000_add_db_value_check_constraints`（9 欄 CHECK）、
  `20261226030000_add_numeric_range_check_constraints`（61 欄數值範圍
  CHECK，排在前一支之後）、`20261226120000_aeq_dead_fields_phase1`
  （只加 `messageText` DEFAULT ''；死欄/死表刪除與日期型別轉換是 phase 2，
  待本批上線穩定後另一個部署，不可合併）、
  `20261227010000_fix_message_text_default_and_fk_guards`（修前一支
  guard 寫死 public 的漏加 DEFAULT 與 FK guard 只比 conname 的漏建，
  正式環境等同 no-op，排在前一支之後套）、
  `20261227020000_dead_fields_phase2`（死欄/死表刪除與日欄位轉
  `date`，約束總數 70→64；須待 phase 1 版上線穩定、備份與唯讀
  盤點後另開離峰窗口，不與 phase 1 同批，排在前一支之後）、
  `20261227030000_watch_time_measured_estimated_split`（觀看時數
  拆欄，約束總數 64→66，見 #52；排在 phase 2 之後，套用後
  盡快換版，換版後照 migrations README 跑一次補修 UPDATE）。
- 已備：`deploy/vps/deploy_entry.sh` 不跑 migration、換版前檢查未套用
  migration 並中止；production 健康檢查比對映像內 migrations 目錄與
  `_prisma_migrations`，有未套用時 `/api/health` 回 503 並自動回滾。
  套用/復原步驟見 `backend/prisma/migrations/README.md`（含 CHECK 兩支的
  盤點查詢與 `migrate resolve` 復原、phase 2 前置盤點與套用順序、
  拆欄補修 UPDATE）。
- 待決選項：(a) 分三段——先 push 並部署不含 phase 2 與拆欄的
  版本（前 8 支）確認 phase 1 穩定，再 push 含 phase 2 不含
  拆欄的 commit 離峰套第 9 支，最後 push 含拆欄的 commit 套
  第 10 支——含 phase 2 或拆欄的 release 一旦 `migrate deploy`
  就一次套完、不套則部署入口中止，三段不可一起 push；(b) 分批套
  （先索引/佇列/family，CHECK 兩支另開離峰窗口）；(c) 延後——但
  延後等於新碼不能部署（新版入口換版前中止；VPS 若還是舊入口
  則健康檢查擋下並回滾），且 #40 的 commit 繼續累積。套用做法
  只依 migrations README「10 支待套 migration 精確套用順序」的
  分段專用目錄流程；不要把未 push 三支綁成一批套，也不要
  「先 push 讓部署中止」再套（中止訊息印的指令會一次套完
  10 支）。
- 建議：(a) 或 (b)，套用前先確認 #26 備份可用；CHECK 兩支套用前後依
  migrations README 盤點約束齊全（CHECK 兩支套完共 70 個，phase 2 後共 64 個，拆欄 migration 後共 66 個）。
- 風險：`20261225120000` 上線後舊版無 fid/gen 的 refresh token 一律
  拒絕、全員需重新登入一次；先套 CHECK、還沒換新碼的窗口內，舊碼未夾
  負時長的關台寫入可能被 CHECK 擋下，套用與換版間隔要短；回滾只換
  映像、不倒回 schema。
- 定案（2026-12-27 依使用者「直接修」指示代為定案，使用者未逐項
  選擇）：選 (a) 分三段——第一段離峰一次依序套完前 8 支並部署
  確認 phase 1 穩定，第二段另開離峰套第 9 支 phase 2，第三段
  套第 10 支觀看時數拆欄，三段不可一起 push。精確指令、順序、
  前置盤點、失敗復原與 phase 2 門檻見
  `backend/prisma/migrations/README.md`
  「10 支待套 migration 精確套用順序」——重點：套用目錄用專用
  目錄（不要用 `~/twitch-release`，其內容停在舊版、照套會假
  成功）、第一段套前確認目錄含 `20261227010000` 且不含
  `20261227020000` 與 `20261227030000`、`migrate status` 列出
  的必須是前 8 支的尾段、備份先行（#26）、不與備份重疊、
  第一段套後逐名比對 70 個 CHECK 且 `convalidated` 為 true
  （phase 2 後共 64 個、拆欄後共 66 個）。狀態：repo 文件已備；
  套用本身需使用者在 VPS 親手執行，未執行、未驗證。事後改法：
  套用前可改選 (b) 分批；套用後 schema 不可倒回（回滾只換映像）。

## #21 GDPR 同意模式

- 現況：登入即寫 `consentedAt`，同意橫幅永遠不出現，`collect*` 預設全開
  （opt-out）。聊天訊息、心跳、觀看時數重算已檢查 `consentedAt`（未同意
  即停收）；追蹤名單同步與 cheer 寫入**沒有** `consentedAt` 閘門
  （cheer 只看 collectionPaused），切 `explicit` 後未同意者的追蹤清單
  照樣同步、cheer 仍以實名寫入，兩者都要列入待決子項。
- 已備：後端 `CONSENT_MODE=login|explicit`（env-schema strict，預設
  `login` 不變，打錯字 fail-fast）。`explicit` 時登入不寫 `consentedAt`，
  橫幅出現、主動接受才寫；橫幅改 API 優先（換帳號/自訂設定後未同意仍會
  再看到）。
- 待決選項：登入是否算有效同意（維持 `login` / 切 `explicit`）。若切
  `explicit`，還需一併決定：既有使用者（已自動寫入、版本同為 1，僅
  `privacy_audit_logs` 可區分主動同意）是否升版重新徵求；「自訂設定」
  路徑不寫 `consentedAt`（設定頁只改 `collect*`）要不要補；追蹤同步
  閘門；`collect*` 預設是否改關；同意頁 `[locale]/auth/viewer/consent`
  （已有、無連結）是否作為正式流程。
- 建議：先拍板「登入是否算同意」這個前提，其餘子項再逐項定；不要只切
  env 就上線。
- 風險：切回 `login` 不是無害回滾——未同意者下次登入會被補寫成已同意。

## #22 CSP nonce 強制切換

- 現況：nonce + strict-dynamic 以 Report-Only 送出，強制版仍是靜態 CSP
  （`'unsafe-inline'`）。三選一未定：強制 nonce 維持全站動態／放棄 nonce
  改靜態／等 Next 免 nonce 嚴格 CSP 機制穩定（見 `frontend/csp.js` 檔頭）。
- 已備：Report-Only 加 `report-uri /api/csp-report`，後端收集端點
  （專屬限流、簽名彙總節流、logger `CSP_REPORT` 分類；狀態碼
  204/400/413/415/429 分開回，解析壞掉不會假裝零報告）。
- 待決選項：上述三選一；若選強制，先看一段時間 `CSP_REPORT` log 確認
  script 類違規為零，並先手動 POST 一筆假報告確認收集有效。
- 建議：先累積報告數據再選；切換步驟為 `frontend/src/proxy.ts` 改送強制
  `Content-Security-Policy`（nonce 版），靜態版保留作底線，GA 開/關各
  驗一次（見 #28）。
- 風險：強制 nonce 讓全站動態渲染（效能/快取代價）；違規未清就強制會
  直接擋掉 script。

## #23 容器非 root

- 現況：正式映像以 root 執行。
- 已備：Dockerfile `ARG RUNTIME_USER=root`（預設不變）、可寫目錄
  （`exports`、`tmp`、`/data`）chown node、程式碼留 root 擁有；CI 另建
  `RUNTIME_USER=node` 映像驗證可寫目錄可寫、程式碼不可寫。
- 待決/前置：VPS volume 權限確認（步驟見 `deploy/vps/README.md`
  「容器非 root」：查掛載、chown 1000、`-u 1000` 試寫、prisma 試跑）。
- 建議：確認通過後在 VPS compose `build.args` 設 `RUNTIME_USER: node`
  重新部署；不要在 compose 加 `user:`（回滾舊映像會受影響），緊急退回
  用 `user: "0:0"`。
- 風險：volume 權限未對齊就切，啟動與健康檢查仍全綠、不會自動回滾
  （錯誤只寫 log），但狀態檔寫入與匯出會失敗、過期 ZIP 刪不掉
  （個資留在磁碟）——出錯看不見，所以確認步驟不可跳過。

## #24 OAuth scope 拆分

- 現況：所有登入者（純觀眾也是）請求全部 6 個 scope（含
  `chat:read/chat:edit`，實際只有 bot 實況主的 token 用來連 IRC）。
- 已備：前後端清單依用途拆三組常數（streamer／bot／viewer），登入仍請求
  聯集，順序與內容不變。本批刻意不加模式開關：登入 URL 由前端清單產生，
  後端開關切不到實際登入；半套開關誤開會刪除並撤銷舊 token、逐人重登
  才恢復。
- 待決選項與切換設計：(1) 純觀眾只給 `user:read:follows`；(2) 實況主
  升級授權流程——進 streamer dashboard 時偵測缺 streamer scope、導向
  re-auth 補授權；(3) bot 專用授權——管理員 bot 帳號獨立 OAuth
  callback，`chat:read/chat:edit` 只給 bot，一般登入移除。
- 建議：(3) 先行（收益最大、影響面最小），(1)(2) 隨後；切換前需實測
  ChatClient readOnly 與 EventSub bits 前提。
- 風險：scope 變更會使既有 token 與新請求不一致，處理不當會逐人被登出
  或 bot 斷線。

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
  訪客與爬蟲。狀態：repo 已改，push 並部署前端後才上線；需
  使用者親手寄一封測試信確認收得到。

## #26 DB 備份機制

- 現況：定案後 repo 已備備份腳本與 cron 範例（見本節末），但
  VPS 是否已啟用、演練未確認，文件不假裝已有備份
  （`PROJECT-STATUS.md` 資料安全表維持 ⚠️）。歷史上 GitHub
  Actions 每日備份與 Turso PITR 已隨遷移失效，不可再引用。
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
- 殘留明示：開過台的刪帳頻道必有 stream_sessions 等參照，有參照列
  不動，頻道名仍會留存——本項只清零參照列，不宣稱刪帳殘留結案。
  選項 (3) 匿名化識別欄位（影響其他觀眾看到的歷史名稱）未採用，
  日後要做再議；直接刪有參照列會連帶刪其他觀眾統計/訊息，不採用。
- 改回：VPS `.env` 設 `ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS=false`
  並重建容器。

## #28 GA 同意閘門

- 現況：有 `NEXT_PUBLIC_GA_ID` 就載入 GA，不看同意。GA 是否啟用本身也
  待確認（repo 無證據證明正式環境已設）。
- 已備：`NEXT_PUBLIC_GA_REQUIRE_CONSENT=true`（build-time）時，GA 等同意
  訊號（橫幅「接受全部」寫入 `ga_consent=granted`）才載入；未設時行為
  與現行完全相同。**預設未改變。**
- 待決選項：是否啟用 GA、是否要求同意後才載入（與 #21 連動）。開啟
  閘門的已知缺口：匿名訪客看不到橫幅、永遠不載 GA；「自訂設定」路徑
  不寫同意訊號；撤回同意不清除訊號；橫幅文案未提 GA。這些要在開啟前
  一併決定（是否需要匿名同意 UI 等）。
- 建議：啟用 GA 前先開閘門並處理缺口，且同步修訂隱私政策「不使用第三
  方追蹤 Cookie」宣稱（#97）。
- 風險：未開閘門就啟用 GA，與隱私政策宣稱直接矛盾。

## #29 隱私開關 10 項語意

- 現況盤點：

  | 開關                           | 狀態                                           |
  | ------------------------------ | ---------------------------------------------- |
  | collectDailyWatchTime          | 生效（心跳寫入與觀看時數對帳排除）             |
  | collectChatMessages            | 生效（訊息 lookup 不收）                        |
  | collectWatchTimeDistribution   | 未生效：無獨立收集表，分布由 daily 衍生        |
  | collectMonthlyAggregates       | 未生效：文案指雷達圖觀看維度，非最活躍月份     |
  | collectInteractions            | 未生效：無獨立收集表                           |
  | collectInteractionFrequency    | 未生效：雷達互動分數由訊息總量衍生             |
  | collectBadgeProgress           | 未生效：徽章為讀取時衍生計算                   |
  | collectFootprintData           | 未生效：文案指整個足跡儀表板                   |
  | collectRankings               | 未生效：百分位讀取/彙總衍生，母體仍含本人      |
  | collectRadarAnalysis           | 未生效：雷達分數讀取時衍生計算                 |

- 已備：暫停收集（collectionPaused）已生效於心跳、聊天訊息、cheer，
  以及追蹤清單同步（cron 與登入觸發皆停，寫入交易內重查；既有追蹤
  不刪）。設定頁文案目前只承諾停收觀看時間與聊天記錄，是否同步更新
  文案待決。
- 未直接遮罩其餘 8 項的原因：回傳 null 會被前端 response guard 拒收
  整包、回 0 是假資訊（如百分位 0 顯示「前 100%」）；只遮
  lifetime-stats 還漏匯出檔與排名母體；且介面開關目前停用，已存 false
  的使用者上線當下畫面會變且改不回來。
- 待決選項：每項的正確語意（停收集 / 停顯示 / 停衍生計算）、前端先加
  「隱藏區塊」欄位再啟用遮罩、匯出與排名母體是否同步排除。
- 建議：逐項定語意後，前端隱藏欄位先行、後端遮罩隨後，匯出與排名
  母體一併處理，避免只遮一半。
- 風險：語意未定就遮罩，會出現假數字或整包被拒；已存 false 者畫面
  突變且無法改回。

## #31 贊助者姓名 / 稽核 IP 保留期限

- **已定案（2026-12-27）**：預設啟用，cheer 贊助者身分 365 天、
  稽核 IP/User-Agent 90 天。`CHEER_IDENTITY_RETENTION_DAYS` 未設=365、
  `PRIVACY_AUDIT_IP_RETENTION_DAYS` 未設=90（1–36500 整數，設 0 停用，
  schema 內轉停用）；data-retention 每日步驟三段獨立執行，log 印實際
  生效設定與處理筆數。隱私政策頁已同步揭露兩個期限。
- 清除內容：過期 cheer 明細清 twitchUserId/userName 並標匿名（bits 與
  列保留，Top 贊助者排行變成近 365 天）；過期稽核列清 ipAddress/
  userAgent（action/timestamp 保留）。清除不可逆，部署後第一個台北
  03:00 的 data-retention 即生效；部署前請先備份 DB，想先看影響筆數：
  `SELECT count(*) FROM cheer_events WHERE "cheeredAt" < now() - interval '365 days' AND
("twitchUserId" IS NOT NULL OR "userName" IS NOT NULL)`，稽核同理換表與欄位。
- 改回：VPS `.env` 設天數或 0 停用。回滾陷阱：舊版 schema 下限為 1，
  `.env` 寫 0 再回滾舊版容器會起不來；本版穩定前要停用改設 `36500`
  （兩版都合法），穩定後才用 0。

## #32 EXCHANGE_CLIENT_IP_SECRET 未設限流共用一桶

- **已定案（2026-12-27）**：啟用順序定案，程式預設**不**改強制
  （`EXCHANGE_CLIENT_IP_SECRET_REQUIRED` 預設 false）。理由：預設強制
  會弄紅 CI 映像 smoke 與全端 e2e（production 且無 secret）、遮住
  migration 預檢診斷、舊入口腳本下可能換版後才崩，且證明不了 Vercel
  端已設同值。新安裝範本 `deploy/vps/.env.example` 已把 secret 與
  `REQUIRED=true` 成對列出，佔位值含 placeholder 字樣、照抄會被擋。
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
  是 success（只改文件的 push 會略過該步驟、job 仍綠，不算驗證）；
  (5) VPS 移除舊公鑰。
- 風險：先刪 repo secret 再建 environment secret，部署會因缺金鑰失敗；
  只改文件的 push 也會留下部署紀錄（既有行為的延伸）。

## #37 git 歷史中的匯出 zip

- 現況：`backend/exports/` 下兩個 viewer 匯出 zip
  （`viewer-data-export-33a406f3-2025-12-17T07-32-20-281Z.zip` 6,202
  bytes、`...T07-48-28-731Z.zip` 6,204 bytes）自 commit `620c1efd`
  （2025-12-17）起在公開 GitHub repo 歷史中；階段 BJ（`975d222d`）已從
  HEAD 版控移除且**未打開檢視內容**，無法確認是否真為個資。
- 已備：HEAD 已無此二檔（`git ls-files backend/exports/` 為空）；歷史
  清除工具未執行。
- 待決選項：(a) 先授權確認內容性質，再決定；(b) 直接 `git filter-repo`
  清除歷史 + force-push，並檢查 fork/cache；(c) 確認非個資後保留歷史
  並記錄理由。若為真個資，還需評估 GDPR 通知義務。
- 建議：(a)——內容性質未確認前不假設是或不是個資；若決定 (b)，與 #40
  的 push 時機一併規劃，避免 force-push 與大批新 commit 互相干擾，且
  所有 clone 需重新同步。
- 風險：force-push 改寫公開歷史，fork 與快取中的副本清不掉；不處理則
  疑似個資持續公開。

## #40 push 後 CI 與部署確認

- 現況：審查 commit 已 push 至 origin/main（2026-12-27 查證時本地
  HEAD 與 origin/main 同步）。之後本地是否又有未 push commit 以
  `git rev-list --count origin/main..HEAD` 當下結果為準，不要引用
  固定數字；是否 push 依使用者當次指示，不要自行 push。push main
  會觸發 CI，`deploy-backend` 在 needs 全綠時部署後端到 VPS
  （backend/ 文件與 root package.json 變更也會觸發後端重部署）。
  已知該次 CI 有 8 支 backend pg 測試失敗，修復在未 push 的本地
  commit；`deploy-backend` needs 含 backend，該次應未部署。
- 待確認：該次 push 其餘 CI 結果（audit、e2e、deploy-backend 是否
  如預期被擋下）、
  VPS `~/twitch/REVISION` 是否已更新為新版、#19 的 10 支 migration（分三段）
  是否已套用、VPS `.env` 與 env-schema 新增 strict 欄位是否相容
  （非法值會 fail-fast 中止部署）、deploy_entry.sh 是否需人工重裝
  （CI 不會自動更新入口）。health 回 200 不可單獨當部署成功證據
  （部署中止時舊容器仍回 200）。
- 建議順序：先查 CI run 結果；若 deploy 因 pending migration 中止，
  依 #19 套用後重新部署；確認 REVISION 更新與 health 正常後，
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
    8 支 pg 修復在本地 commit `9b43ce3a`，未 push。
  - 兩次 push 後端都未部署，但 Vercel 不等 CI，正式站可能是
    新前端配舊後端（新前端回應形狀檢查會拒收不符的舊格式）。
    下次 push 後確認清單第一項：比對 Vercel 部署 commit 與
    VPS `~/twitch/REVISION`；其後依序查 CI 全綠、deploy-backend
    是否被待套 migration 中止（#19）、health 與登入抽測。
  - mutation 兩次綠燈是當時門檻 70、2 個模組；現行門檻已提高
    （未 push 的本地 commit），不涵蓋現行門檻，待下次 CI 證明。
  - 狀態：紀錄已文件化；VPS 部署與 migration 套用未驗證，
    不宣稱已部署。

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
- 首次部署前確認三 job 在 main 上都綠過，否則會與待套 migration
  一起卡住部署。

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
- 需使用者操作：依 #19 套用 migration 後盡快換版；換版後照
  `backend/prisma/migrations/README.md` 跑一次補修 UPDATE
  （清舊碼寫的不一致列）；離峰跑一次全量重算（總數可能下降，
  跑前先看對帳 log 偏高規模）。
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
  前端交換逾時預設 75 秒維持不變（35 + token 交易最壞約 21
  = 56 秒 < 75 秒，守衛測試鎖住；56 秒是一般情況，upsert
  等連線/鎖的極端情況可再疊加）。程式不寫死 Vercel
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
  狀態：repo 已改；**push 前可無痕撤掉，push 後對已散布版本
  不可撤回**——列入 push 前確認清單，使用者若要改選其他條款
  須在 push 前提出。

## #97 GDPR/隱私文件宣稱與現況對齊

- 現況：多處文件宣稱與實際行為有落差，逐項如下（細節見各對應項）：
  隱私政策寫「不使用第三方追蹤 Cookie」，但 GA 只要設
  `NEXT_PUBLIC_GA_ID` 就會載入（#28，同意閘門已備、預設關）；同意流程
  是登入即寫 `consentedAt`、橫幅不出現（#21）；隱私開關 10 項中 8 項
  未生效（#29）；聯絡信箱已換作者信箱、push 後上線（#25）；
  `README.md` 功能表
  「2.5 隱私與授權控制 (GDPR) ✅」未標示上述待決事項。
- 已備：`README.md` 已部分誠實標示（同意紀錄待決策、GA 啟用須先修訂
  隱私政策、自動備份待確認）；隱私政策已揭露審計 IP/UA 與擴充功能
  收集（逐段去重紀錄保留 14 天、彙整時數長期保存）。AFA 已修正
  README「同意橫幅不控制」過時敘述
  （閘門已備、預設未開）。
- 待決選項：(a) 文案先行——把宣稱改到與現況一致（標示待決/未生效），
  功能拍板後再改回；(b) 功能先行——#21/#28/#29/#25 全部拍板實作後一次
  修文案，期間落差保留。
- 建議：(a)；文件誠實標示不需等功能，且避免使用者依宣稱做隱私決定。
  #21、#25、#28、#29、#31 任一拍板上線時，同步更新隱私政策與 README
  對應
  段落（列入該批驗收）。
- 風險：(b) 期間宣稱與實際不符持續存在；(a) 文案改動需注意不要把
  「未生效」寫成已承諾的時程。
