# Changelog

本檔自 2026-12-26 起維護。
在此之前的版本紀錄見 [`PROJECT-STATUS.md`](./PROJECT-STATUS.md)
的歷史段落與 git log，不在此回溯補寫，避免憑印象重建。

格式參考 Keep a Changelog 的分類（Added / Changed / Fixed /
Removed / Security），但不宣稱語意化版本：正式環境以 main 最新
提交部署（見 [`deploy/vps/README.md`](./deploy/vps/README.md)），
`~/twitch/REVISION` 記錄線上 commit。審查修復的逐票紀錄在
commit message（`fix(review-r6-XX): …`，查法見
[`CONTRIBUTING.md`](./CONTRIBUTING.md)），本檔只記使用者或維運
感受得到的變更。

## Unreleased

### Added

- 維運文件：人工回滾、DB 備份還原、金鑰輪換與事故處理步驟
  （`deploy/vps/README.md`）、VPS compose 與 env 範本
  （`deploy/vps/docker-compose.example.yml`、`.env.example`）。
- CSP 報告收集端點（強制 CSP 違規回報）。
- 多項功能的工程準備開關：exchange 強制密鑰預設不啟用；主動告警、GA 同意閘門、明確同意模式、session
  絕對上限（30 天）、保留清理（cheer 身分 365 天、稽核 IP
  90 天）與孤兒頻道清除已定案預設啟用。決策與改回方式見
  `docs/technical/pending-decisions.md`。

### Changed

- 遊戲統計標明計算口徑：每場整場時數計入該場最後記錄到的分類，
  場中換分類不拆分；場次列表同步標為「最後分類」。計算方式
  未變，數字與先前相同。

- Twitch 上游錯誤改映射為 502/429，不再一律 500。
- 狀態變更端點加 CSRF Origin 檢查（`FRONTEND_URL` 須等於實際
  dashboard origin，否則帶 cookie 的寫入會被拒）。
- 宣告多實例（`BACKEND_INSTANCE_COUNT > 1`）時拒絕啟動 cron，
  health 顯示 degraded（後端目前僅支援單實例）。
- 資料匯出涵蓋範圍補齊，移除「完整副本」宣稱。
- 登入逾時與代理上限對齊調整。
- 每日重 job 改以台北凌晨排程；自訂
  `DATA_RETENTION_CRON_EXPRESSION`、
  `CLEANUP_HEARTBEAT_DEDUP_CRON` 亦改以 `Asia/Taipei`
  解讀，已自訂時刻的維運者須核對。DB 連線池拆一般與
  job 兩池，預設合計 16 條，PostgreSQL `max_connections`
  須容納。
- refresh token family 上線後，舊格式 refresh token 一律拒絕，
  全員需重新登入一次（新碼上線後生效）。
- DB 每日備份腳本與 crontab 範例（`deploy/vps/backup.sh`）：
  驗證通過才算完成、保留 14 份、異地複本掛勾；VPS 啟用與
  還原演練待人工執行，見 `deploy/vps/README.md`。
- 隱私政策聯絡信箱改為已公開的作者信箱（原為佔位地址）。
- 補上 MIT `LICENSE` 檔（恢復 README 先前宣稱的授權條款）。
- 觀看時數改拆 measured（實測）/estimated（推算）兩欄取較大，
  足跡卡標示可能含推估，資料匯出加兩欄；拆欄 migration
  已套，全量重算待確認，見
  `docs/technical/watch-time-single-source.md`。
- 主動告警預設啟用（log 通道；設 `ALERT_WEBHOOK_URL` https
  URL 後外送，明寫 `ALERT_ENABLED=false` 才關）。
- session 絕對上限預設 30 天、cheer 身分保留 365 天、稽核
  IP 保留 90 天、刪帳孤兒頻道清除預設啟用（清除不可逆；
  設 0 或 false 可關，見 pending-decisions）。
- 刪帳頻道匿名化預設啟用：無活躍追蹤者後頻道名與摘要名
  改為「已刪除頻道」、識別欄位清除，並刪除該頻道的影片與
  剪輯列及失聯追蹤者（無有效 token 且 90 天未更新）的
  追蹤列，統計以 channel id 保留；
  不可逆、重新登入不接回舊統計，仍有活躍追蹤者時維持
  顯示原名。設 `ACCOUNT_DELETION_ANONYMIZE_CHANNELS=false`
  可關（只停後續處理）；部署後第一個每日保留清理即生效，
  備份未就緒前請先設 false，見 pending-decisions #27。
- 明確同意改為預設：登入不再自動寫同意，未同意期間暫停收集
  （觀看、聊天、追蹤清單同步；Cheer 改匿名），舊版登入同意
  會重新徵求；橫幅接受全部、自訂確認或同意頁主動同意才寫入。
- 隱私開關 10 項全生效：2 項收集開關停收新資料，8 項顯示
  開關關閉後遮罩隱藏、排名不納入計算。
- Google Analytics 同意閘門預設啟用：未同意與匿名訪客不載入，
  設定頁可另行開關。
- 登入 scope 拆分：預設觀眾登入只請求追蹤權限，實況主改用首頁
  實況主登入或儀表板升級橫幅授權；聊天 bot 既有授權含 chat:read
  可照常監聽，建議以 mode=bot 重新授權移除 chat:edit，授權失效
  後也必須用 mode=bot 恢復。拆分後取得的較寬授權不會因觀眾登入
  被降級；拆分前的舊授權含 chat:edit，第一次觀眾登入會縮減，
  實況主請改用實況主登入。

### Fixed

- 設定頁資料摘要「追蹤頻道」改算追蹤清單筆數（原誤算近 90 天
  留過言的頻道數，追蹤多但少留言者數字偏低）；訊息數與最早/
  最近訊息標明只涵蓋近 90 天。
- 四處標示與實際一致：忠誠徽章改標累積活躍天數（非追蹤期間）；
  Bits 贊助者排行改只計所選期間並在標題標明天數；遊戲分類圖
  新增顯示開關，全部隱藏時不再殘留；擴充彈窗心跳改標「本輪」
  並註明約每分鐘上傳後重新計算。
- 補上三處觸控或鍵盤看不到的內容：模板管理的「載入」「刪除」
  按鈕改為常駐顯示；開台時段熱力圖下方新增可展開的每格時數
  表格，報讀也讀得到；遊戲分類圖長條旁直接標出時數，並註明
  只列時數前 5 名。
- 單場每小時觀眾圖的提示框原本顯示 UTC 原始字串，與座標軸
  差數小時；改為與座標軸相同的本地時間，兩處都顯示到分鐘。
- 足跡頁排名卡不再顯示假排名：追蹤但未觀看也未留言的頻道、
  以及排名母體不足兩人的頻道，排名卡改為隱藏，不再顯示
  「前 100.0%」。
- 頻道頁觀看時數趨勢標題與實際範圍一致：自訂日期範圍標為
  「自訂範圍：N 天」不再寫「過去 N 天」；「全部」實際查過去
  365 天，標題照實寫天數；換範圍載入中標題維持圖表目前
  顯示的範圍，載入完成才切換。
- 擴充功能 popup 不再一直顯示舊的追蹤頻道：關掉所有 Twitch
  分頁立即顯示無，暫停或切到背景約 90 秒後顯示無；還在看時
  週期送出後不會閃成無。從未登入或已登出時不顯示追蹤中；
  憑證失效（401/403）期間會同時顯示「未登入」與頻道名，
  心跳待重新同步後補送。
- 已登入者授權未完成（取消、逾時或失敗）回到首頁時，改為
  顯示「授權未完成」提示與前往儀表板的按鈕，不再直接跳轉
  吞掉提示；登入狀態暫時查不到時也不再寫成登入失敗。

- 共享聊天由他台轉送進來的訊息不再計入本台的觀眾訊息數、
  互動統計 bits 與聊天推算的觀看時數；擴充功能實測時數與
  收益頁 Cheer（走 EventSub）不受影響。舊資料未記錄來源
  頻道，已多計的舊統計無法回補區分。
- 收益總覽與 CSV 混用期間：總覽「總預估收益」原為整月訂閱費率
  加本月至今 Bits、佔比同口徑，改為本月至今同期間折算（本月
  快照平均月費率 ÷ 30 × 已過天數，與 Bits 相加；本月無快照時
  標示無法折算、總額僅含 Bits），頁面標示期間（UTC）與快照
  涵蓋天數，訂閱分頁金額標明為最新月費率。CSV 的 `SubRevenue`
  改名 `SubMonthlyRate`（整月費率、逐日加總放大約 30 倍，依欄名
  解析的腳本須改名；欄位位置不變），新增末欄 `SubDailyEstimate`
  （費率/30，可與 `BitsRevenue` 同期間加總）；無快照日兩訂閱
  金額欄留空，缺快照時 `SubDailyEstimate` 加總低於 PDF 的平均
  外推值，對帳可用 `AVERAGE(SubMonthlyRate) × 天數 / 30`。
- 收益 PDF 匯出總額混用期間：選 7/90 天時訂閱收益都只算一個月，
  改以期間每日快照的平均月費率按天數折算（days/30）並印快照
  覆蓋率；期間無快照時訂閱收益印 N/A、總額標明只含 Bits。
- 「實況設定」編輯中遇到斷線重連或背景重新整理時，不再把未儲存
  的標題、分類、標籤改回伺服器上的值，也不會因重新載入失敗而
  換成錯誤畫面。
- 沒開台的日子在聊天室留言不再被記成觀看時數（推算只計場次
  內的時間，兩場之間的離線空檔也不計）；留言數照記。部署前
  已灌入的歷史推算值不會自動回補，該日再被重算時會下修修正。
- 語言切換不會留存：切到 English 後點站內連結變回中文、英文
  瀏覽器選繁體中文被轉回英文。切換改整頁導覽並寫入語言
  cookie，同一次瀏覽期間點站內連結不再變回原語言；該
  cookie 為工作階段 cookie，關閉瀏覽器後通常失效（瀏覽器
  設為還原上次工作階段時可能保留），之後開不帶語系前綴的
  網址改依瀏覽器語言判定。切換時網址的 query/hash 一併保留。
- 直播結束後，關台前最後留言者的推算觀看時數不再多算最多
  約 10 分鐘：結束場次時同交易排入重算待辦並喚醒補撈，把
  延伸到關台後的推算截回實際結束時間；誤結束後重開的場次
  也會補排，恢復被假結束截短的時數。部署前已多算的舊資料
  不自動回補。

### Security

- 隱私恢復界線：暫停收集、未同意或關閉每日觀看時數期間積存
  的擴充功能心跳，在恢復、同意或重新開啟後不再被補計（起點
  早於界線的區段整段拒收）；聊天推算的回推起點同樣不跨界線，
  界線前已合法累積的時數保留，不因恢復或重新同意被抹掉。
  stage4 套用第 11 支 migration 並部署新碼後生效，見
  migrations README「恢復界線」節。
- CSP nonce + strict-dynamic 由 Report-Only 轉強制執行，保留
  report-uri 收集；全站 HTML 改動態渲染（靜態快取讓位）。
- production 照抄 `deploy/vps/.env.example` 的密鑰範本值會拒絕
  啟動（含 `.env` 內 `NODE_ENV=production` 的情況）：
  `APP_JWT_SECRET`、`VIEWER_TOKEN_ENCRYPTION_KEY`（格式須為
  32 bytes base64），以及有設定時的 `EVENTSUB_SECRET`、
  `EXCHANGE_CLIENT_IP_SECRET`。其餘 `replace-with` 值不會被
  擋，例如 `TWITCH_CLIENT_SECRET` 與 `DATABASE_URL` 內的
  密碼，部署前須自行換成真值。
- 後端容器預設以非 root（uid 1000）執行；VPS 部署前須依
  `deploy/vps/README.md` 把 volume chown 1000，否則啟動試寫
  失敗並自動回滾。

## 維護規則

- 改到使用者可見行為、部署／維運步驟或資料格式的提交，
  在同一提交把條目加到 Unreleased 對應分類；純文件變更
  （文件整理、狀態標示）不記。
- 發布（推上 main 並確認部署完成）後，把 Unreleased 內容
  移到以日期為標題的段落，標明線上 commit（REVISION）。
- 尚未定案的事項不要寫成本檔的
  已完成變更；現況見
  `PROJECT-STATUS.md` 待使用者事項。
