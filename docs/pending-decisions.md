# 待使用者拍板事項：工程準備與決定點

本文件彙整需要使用者決定、工程端先備好可選機制的事項。所有機制
預設不啟用或維持現行行為；啟用前請先讀各節的影響與順序。

## #63 主動告警通道（待選通道）

已備：`ALERT_ENABLED=true` 後每 `ALERT_EVALUATION_INTERVAL_MS`
（預設 5 分鐘）評估 job 狀態與收益/匯出佇列，告警經 log 通道，
`ALERT_WEBHOOK_URL` 有設時另送 webhook（只接受 https、不跟隨
轉址、10 秒逾時；payload 同時帶 Discord `content`、Slack `text`
與通用 `alerts`）。同 key 冷卻 `ALERT_COOLDOWN_MS`（預設 1 小時）
去重，送出失敗不消耗冷卻、下輪重送，恢復後清除狀態。

規則：job 卡住（JOB_STUCK）立即 critical；job 連續
`ALERT_JOB_CONSECUTIVE_FAILURES`（預設 3，每日 job 為 1）輪
`failed>0` 告警（只截斷/跳過的 partial 不計）；佇列等待/active
年齡與失敗率門檻與 admin performance 路由共用。

待決：通道選 Discord / Slack / 其他 webhook，或只留 log；
是否需要內網 http webhook（目前 https only，URL 常含 token）；
門檻與冷卻是否調整。注意：程序本身掛掉時發不出告警，仍需
外部監控（uptime 檢查）。

## #29 隱私開關 10 項盤點

| 開關 | 狀態 |
|---|---|
| collectDailyWatchTime | 生效（心跳寫入與觀看時數對帳排除） |
| collectChatMessages | 生效（訊息 lookup 不收） |
| collectWatchTimeDistribution | 未生效：無獨立收集表，分布由 daily 衍生 |
| collectMonthlyAggregates | 未生效：文案指雷達圖觀看維度，非最活躍月份 |
| collectInteractions | 未生效：無獨立收集表 |
| collectInteractionFrequency | 未生效：雷達互動分數由訊息總量衍生 |
| collectBadgeProgress | 未生效：徽章為讀取時衍生計算 |
| collectFootprintData | 未生效：文案指整個足跡儀表板 |
| collectRankings | 未生效：百分位讀取/彙總衍生，母體仍含本人 |
| collectRadarAnalysis | 未生效：雷達分數讀取時衍生計算 |

暫停收集（collectionPaused）另已生效於：心跳、聊天訊息、cheer，
以及本次補上的追蹤清單同步（cron 與登入觸發皆停，寫入交易內
重查；既有追蹤不刪）。設定頁文案目前只承諾停收觀看時間與
聊天記錄，是否同步更新文案待決。

其餘 8 項未直接遮罩的原因：回傳 null 會被前端 response guard
拒收整包、回 0 是假資訊（如百分位 0 顯示「前 100%」）；只遮
lifetime-stats 還漏匯出檔與排名母體；且介面開關目前停用，
已存 false 的使用者上線當下畫面會變且改不回來。待決：每項的
正確語意（停收集 / 停顯示 / 停衍生計算）、前端先加「隱藏區塊」
欄位再啟用遮罩、匯出與排名母體是否同步排除。

## #32 EXCHANGE_CLIENT_IP_SECRET 未設限流共用一桶

已備：`EXCHANGE_CLIENT_IP_SECRET_REQUIRED=true` 時 production
未設 secret 啟動 fail-fast（在 env-schema `validateEnv`，deploy
換版前預檢載入 db/prisma 時就會擋，不會換掉舊容器才崩）。
預設 false 維持現行 warn，現行部署不會無預警全掛。

啟用順序（重要）：先在 Vercel 與 VPS 兩邊設好相同 secret 並
確認 exchange 限流以客戶端 IP 計數生效，最後才開 REQUIRED。
回滾用同一份 .env，順序錯可能連舊版都起不來。注意 REQUIRED
只證明後端有 secret；Vercel 沒設或不同值時仍會退回共用 IP，
是否加「已設但驗簽失敗」的節流警告待決。

## #33 session 絕對上限

已備：`SESSION_ABSOLUTE_MAX_DAYS` 未設 = 現行滑動 7 天無上限；
有設（1–3650 整數）時 refresh family 自登入起超過上限不可再
換發，正常到期回 invalid 不誤判盜用。建議值 30 天待確認。

啟用影響：回溯既有 session，超齡者在 access token 過期
（約 1 小時內）後被登出；擴充功能 token 效期 7 天且不綁
family，最多可再活 7 天。

## #31 贊助者姓名 / 稽核 IP 保留期限

已備（data-retention 每日步驟，env 未設不發 SQL）：
`CHEER_IDENTITY_RETENTION_DAYS` 有設時，過期 cheer 明細清
贊助者身分（twitchUserId/userName）並標匿名，bits 與列保留；
`PRIVACY_AUDIT_IP_RETENTION_DAYS` 有設時，過期稽核列清
ipAddress/userAgent，稽核 action 保留。

建議值待決：cheer 身分 365 天、稽核 IP 90 天（保守起點）。
啟用影響：Top 贊助者排行由全歷史變近 N 天、本人匯出的 cheer
紀錄身分變少；清除不可逆，啟用前先確認 DB 備份，並先查影響
筆數（`SELECT count(*) FROM cheer_events WHERE "cheeredAt" < now() - interval '365 days' AND ("twitchUserId" IS NOT NULL OR "userName" IS NOT NULL)`，稽核同理換表與欄位）。

## #27 刪帳 channels 殘留

現行：刪帳把 streamer 頻道改 external、streamerId=null；有
追蹤者繼續監控，無追蹤者由同步 job 停用但列與歷史殘留。

已備：`ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS=true` 時，
data-retention 只刪 streamerId IS NULL、external、已停用、
且全部關聯零參照的 channel 列（不 cascade 刪任何歷史）。
有參照的殘留列不動。

待決保留政策三選一：(1) 保留現行（其他觀眾歷史完整）；
(2) 只刪零參照列（已備，開啟即可）；(3) 匿名化頻道名等
識別欄位（需另做，影響其他觀眾看到的歷史名稱）。直接刪有
參照的列會連帶刪其他觀眾的統計/訊息/摘要，不建議。
