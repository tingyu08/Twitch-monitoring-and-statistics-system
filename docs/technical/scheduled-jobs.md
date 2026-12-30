# 排程總表（Scheduled Jobs）

> 現況文件（2026-12-27 更新）。
> 依 `backend/src/jobs/` 與 `backend/src/jobs/index.ts` 整理；
> 新增／調整 job 時同步更新本表與 `index.ts` 的 cron 預檢清單。

程序時區固定 UTC（Dockerfile `TZ=UTC`）。下表「預設排程」為
cron 表達式，未特別註明者以 UTC 解讀；標 Asia/Taipei 者在
程式碼明示 `timezone`。可用 env 覆蓋的表達式在啟動時預檢，
非法值直接啟動失敗（`validateCronExpressions`），不要等
分階段啟動才發現。

後端只跑單一實例：多數 job 只靠程序內 `isRunning` 防重入，
無跨實例 leader lock；宣告 `BACKEND_INSTANCE_COUNT > 1` 時
`startAllJobs` 拒絕排程（auto-join 與告警評估例外，health degraded），
沒宣告的第二個實例偵測不到（見
[`../adr/0001-single-instance-manual-migration-deployment.md`](../adr/0001-single-instance-manual-migration-deployment.md)）。

## 啟動階段（`startAllJobs`）

production 的 `startAllJobs` 在程序啟動約 60 秒後才跑
（等 EventSub／快取預熱），下表「立即」指 `startAllJobs`
執行當下；記憶體偏高時 channel-stats-sync 還會再延後。

| 階段 | 時機 | Job |
| ---- | ---- | --- |
| 1 | 立即 | stream-status、update-live-status、validate-tokens |
| 2 | 延遲 5 分鐘 | aggregate-daily-messages、update-lifetime-stats、channel-stats-sync（另有記憶體守衛延遲） |
| 3 | 延遲 10 分鐘 | data-retention、sync-user-follows、sync-videos、sync-subscriptions、cleanup-extension-heartbeat-dedup、watch-time-reconciliation |
| 其他 | `startAllJobs` 開頭（cron 預檢後、多實例拒絕 cron 之前） | alert-evaluation（setInterval 非 cron，`ALERT_ENABLED` 預設啟用、明寫 false 才關；webhook 未設只寫 log；首次評估在一個間隔後，預設 5 分鐘） |
| 其他 | server.ts 在 Twitch 初始化後 | auto-join-live-channels（不經 `startAllJobs` 啟動、task 有登記，`stopAllJobs` 另外 `stop()` 清 handle） |

## Job 清單

| Job（檔案） | 預設排程 | Env 覆蓋 | 用途 |
| ----------- | -------- | -------- | ---- |
| `stream-status.job.ts` | `20 */5 * * * *`（每 5 分鐘） | `STREAM_STATUS_CRON` | 檢查實況主開播狀態並更新 DB |
| `update-live-status.job.ts` | `30 * * * * *`（每分鐘） | `UPDATE_LIVE_STATUS_CRON` | 即時直播狀態更新 |
| `auto-join-live-channels.job.ts` | `0 2-59/5 * * * *`（每 5 分鐘） | `CHECK_LIVE_CRON` | 加入直播中頻道的聊天室（錯開 stream-status） |
| `validate-tokens.job.ts`（排程在 `index.ts`） | `0 4 * * *` Asia/Taipei | 無 | 每日驗證活躍 Twitch token |
| `aggregate-daily-messages.job.ts` | `15 * * * *`（每小時） | `AGGREGATE_DAILY_MESSAGES_CRON` | 訊息聚合到每日 agg 表 |
| `update-lifetime-stats.job.ts` | `30 2 * * *` Asia/Taipei（每日 02:30 台北時間） | 無（寫死） | lifetime 統計增量重算（只升不降；全量重算走受控腳本） |
| `channel-stats-sync.job.ts` | `35 * * * *`（每小時） | `CHANNEL_STATS_CRON` | 從 Twitch API 同步頻道統計 |
| `sync-user-follows.job.ts` | `50 * * * *`（每小時） | `SYNC_FOLLOWS_CRON` | 同步使用者追蹤名單；停用無人追蹤、也沒有觀眾看過或留言過的外部頻道，並恢復監控仍有觀看紀錄的停用頻道（刪帳頻道無人追蹤即停用、不恢復） |
| `sync-videos.job.ts` | `0 0 */6 * * *`（每 6 小時） | 無（寫死） | VOD 與剪輯同步：實況主本人，以及有人追蹤、看過或留言過的頻道（刪帳頻道僅在仍有人追蹤時同步） |
| `sync-subscriptions.job.ts` | `20 0 * * *` UTC（每日） | `SYNC_SUBSCRIPTIONS_CRON` | 訂閱快照同步（入列後 worker 以 attempts 12、30s 指數退避約 17 小時窗當天補跑；實際成敗記 job-status `sync-subscriptions-worker`，producer 只代表入列） |
| `data-retention.job.ts` | `0 3 * * *` Asia/Taipei（每日） | `DATA_RETENTION_CRON_EXPRESSION` | 分級保留政策與過期刪除 |
| `cleanup-extension-heartbeat-dedup.job.ts` | `20 5 * * *` Asia/Taipei（每日） | `CLEANUP_HEARTBEAT_DEDUP_CRON` | 清理 heartbeat dedup 舊資料（保留天數下限 2 天） |
| `watch-time-reconciliation.job.ts` | `10 6 * * *` Asia/Taipei（每日） | `WATCH_TIME_RECONCILIATION_CRON` | 觀看時數唯讀對帳（只 log 不改資料） |

注意：`CHECK_LIVE_CRON` 調慢時，auto-join 的卡住看門狗
（5 分鐘週期的 2.5 倍）須一併放大；`UPDATE_LIVE_STATUS_CRON`
調慢時同理須放大該 job 的門檻，見各檔註解。
