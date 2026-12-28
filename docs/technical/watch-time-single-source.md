# 觀看時數單一來源方案

狀態：**已定案並實作拆欄合併（2026-12-27 使用者指示直接修，
依 §5 建議選項）**。daily 拆 measured/estimated 兩欄、有效值
取較大；lifetime/summary 仍增量同步、讀取面 GREATEST 未拿掉
（B-3 待全量重算後，見 §4）。§1 表格為當時快照，§2 各點
現況以標記為準。

範圍：觀眾觀看時數（viewer watch time）。`channel_daily_stats.streamSeconds`
（該表已於死欄位 phase 2 刪除）與 `stream_sessions` 是「開台時數」，不在本題。

## 1. 現況：三份時數、多個寫入者

（下表為 HEAD `befdfcaf` 快照；其中「chat 上修不同步」與
「`runLifetimeStatsUpdate(true)` 無任何入口」已不成立，見 §4。）

| 儲存                                        | 欄位                      | 寫入者（查證於 HEAD `befdfcaf`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `viewer_channel_daily_stats`（daily）       | `watchSeconds` + `source` | ① extension 心跳 flush（`heartbeat-ingest.repository.ts` upsert，ADX 自 `heartbeat-ingest.service.ts` 拆出）：`source IN ('chat','message')` 的列整列取代為實測值，extension 列累加（`LEAST` 上限）。② chat 推算（`watch-time.service.ts` 約 L311）：依訊息時間軸重算整天估算，`WHERE source <> 'extension'` 才寫，`source='message'`；有清除標記（clear marker）當天改 `GREATEST` 保留。③ 訊息 flush（`viewer-message.repository.ts` `upsertDailyStats`）：只建 `watchSeconds=0, source='chat'` 的列並累加 `messageCount/emoteCount`，不動時數。④ 隱私清除（`message-clear.service.ts`）：刪純聊天日、清訊息時調整。 |
| `viewer_channel_lifetime_stats`（lifetime） | `totalWatchTimeMinutes`   | ① 心跳 flush：加差值分鐘；負差（估算被實測取代）時以 `FLOOR(SUM(daily.watchSeconds)/60)` 重算覆寫。② chat 推算下修時（SX）同步以 SUM(daily) 重算下修；**上修不同步**。③ 每日 lifetime job（`lifetime-stats-aggregator.service.ts`）：由 SUM(daily) 重算，但增量模式 `preventDecreases` 用 `CASE/GREATEST` 只升不降；全量 `runLifetimeStatsUpdate(true)` 才允許下降，且**無任何入口**（無 API / CLI / 排程呼叫）。④ 訊息 flush 建列（時數 0）。                                                                                                                                  |
| `viewer_channel_summary`（summary）         | `totalWatchMin`           | 多處寫：心跳負差同步下修、chat 下修同步、viewer.service 摘要刷新（讀時以 `GREATEST(lifetime, summary, daily SUM)` 顯示並背景回寫）、follow-sync 刷新等。                                                                                                                                                                                                                                                                                                                                                                                                                        |

讀取面也不一致：頻道列表取三者 `GREATEST`（`viewer.service.ts` 約 L573），
足跡 / 徽章（`badge.service.ts`）只讀 lifetime。

## 2. 不一致來源

1. **chat 上修不同步 lifetime**（已修，WN C-1，見 §4）：chat 推算把 daily 調高後，lifetime/summary
   要等每日 job 才跟上（差約一天）；列表因 GREATEST 看得到新值，足跡/徽章
   看不到——同一使用者兩個畫面數字不同。
2. **同日第一筆心跳取代整天 chat 估算**：心跳 flush 對 `chat/message` 列是
   「取代」而非合併；裝了 extension 的人當天只開一下下，整天 chat 估算被
   少量實測秒數覆蓋，總數可能反而變小（負差重算會把 lifetime 一起拉下）。
3. **偏高不自癒**：每日 job 只升不降，任何歷史高估（舊 bug、估算膨脹）永久
   留在 lifetime；修正路徑 `runLifetimeStatsUpdate(true)` 已有受控腳本入口
   （`db:recompute:lifetime-stats`，須帶確認旗標），但仍須人工執行。
4. **chat 重算佇列只在記憶體**（已修，WN C-3 落 DB，見 §4）：`viewer-message.repository.ts` 的
   `scheduleWatchTimeFlush` 為程序內佇列，部署/重啟即遺失待重算配對，
   遺失當天可能停在 0 秒或舊估算（對帳的「有訊息但從未重算的已關閉日」
   就是盯這個）。
5. **跨午夜口徑不同**：daily 以 UTC 日切分；心跳區段不拆分、歸開始日；
   chat 推算以 dayStart/dayEnd clamp。同一段觀看在兩條路徑可能落在不同日，
   取代/重算時互相覆蓋的邊界不一致。
6. **`source` 標籤混雜**：`'chat'`（flush 建的 0 秒列）與 `'message'`
   （推算估算）語意接近但不同，schema 註解原本還漏列 `'message'`（UL 已補）。

## 3. 方案比較

### A. 事件表（append-only watch events）

每段觀看寫一列事件，daily/lifetime 全由事件聚合。

- 優點：理論上最乾淨、可重播、可稽核。
- 缺點（不選）：chat 估算是「重算整天」而非事件，估算值會隨訊息增刪改變，
  不適合 append-only（要嘛寫修正事件、要嘛刪改，失去 append-only 意義）；
  歷史回填受保留期限制——訊息只留 90 天、心跳 dedup 只留 14 天，
  回填不出完整歷史；寫入量與遷移成本最高。

### B. daily 為唯一權威 + measured/estimated 拆欄（建議）

`viewer_channel_daily_stats` 為唯一權威來源；新增
`measuredWatchSeconds`（extension 實測）與 `estimatedWatchSeconds`
（chat 推算）兩欄（或等價拆分），`watchSeconds` 改為依決策規則導出的
有效值；lifetime/summary 一律由 `FLOOR(SUM(daily.watchSeconds)/60)` 重算，
不再各自增量維護。

- 優點：實測與估算不再互相覆蓋（解不一致 2）；lifetime 可自癒重算
  （解 3）；讀取面統一（解 1）；遷移可分步、每步可回退。
- 缺點：需要 migration 與回填（舊列依 `source` 分類：`extension`→measured，
  其餘→estimated；`source` 後加、早期列全標 chat 且可能有秒數，
  不可假設 chat 列為 0）；同日合併規則已定案取較大（§5-1）。

### C. 先收斂寫入（B 的前置）

不改 schema，先把寫入收斂：所有 daily 時數變更走單一函式、變更後同 tx
重算 lifetime/summary（或標記 dirty 由 job 重算）；chat 上修也同步；
給 `runLifetimeStatsUpdate(true)` 一個受控入口（如管理腳本）。

- 優點：風險低、立刻消除「差一天」與「偏高不自癒」。
- 缺點：取代語意（不一致 2）仍在；三份儲存仍並存。

**建議：先 C 後 B**，分階段如下，每步獨立 commit、可獨立上線。

## 4. 分階段步驟（每步獨立 commit）

0. **UL（本階段）**：本文件 + 每日唯讀對帳 job（只 log 不改資料）+
   schema/註解標示。先量測不一致的實際規模，再決定後續急迫性。
1. **C-1 chat 上修同步**：chat 推算寫入後（不只下修）同 tx 以 SUM(daily)
   重算 lifetime/summary，比照 SX 下修路徑；或改標 dirty 交每日 job
   （二選一，實作時依寫入量評估）。附測試。
   **已完成（WN）**：下修維持精確覆寫，其餘無條件只升不降同步
   （`UPDATE ... FROM (SELECT FLOOR(SUM/60)) WHERE col < minutes`），
   不牴觸 §5-2；足跡當天起含估算值。拆欄後第一筆心跳不再
   取代估算，有效值不下降。
2. **C-2 全量重算入口**：為 `runLifetimeStatsUpdate(true)` 加受控入口
   （管理腳本，需明確參數），並在對帳告警持續偏高時手動執行；
   依 §5-2 定案維持手動受控執行。
   （入口已存在：`backend/src/scripts/recompute-lifetime-stats.ts`，
   需 `--confirm-full-recompute` 旗標。）
3. **C-3 重算佇列持久化**：chat 重算待辦落 DB（或啟動時掃描
   「有訊息、時數 0、source='chat'、已關閉日」補排；UM：須排除
   collectDailyWatchTime=false 等重算資格不符者，其 0 秒列永遠不會被重算，
   不排除會反覆重掃），解不一致 4。
   **已完成（WN）**：採落 DB（`watch_time_recalc_queue` 表，migration
   待 VPS 先套用再部署）；flush 交易內 INSERT、重算交易內 DELETE
   （同持 per-viewer advisory lock，不需 generation guard），記憶體
   佇列每輪補撈超過 60 秒且 7 天內的待辦；overflow 只延後不遺失，
   關機沒排完的待辦重啟續跑、不計 dropped。場次結束（AIZ）也在
   結束交易內把 endedAt 前 10 分鐘窗口內留言者排進同一待辦表
   （`stream-session.service.ts`，DO UPDATE 鎖既有列防重算搶先
   以未結束場次寫入多算，createdAt 回撥避開補撈年齡門檻），
   呼叫端 commit 後喚醒補撈；誤結束重開時清 endedAt 前補排。
   endedAt 被拉回 7 天前者待辦超出補撈窗、不修正（既有限制）。
4. **B-1 schema 拆欄（已完成）**：daily 新增 measured/estimated 欄 +
   回填 migration（`20261227030000_watch_time_measured_estimated_split`，
   待 VPS 套用）；刻意不加等式 CHECK（舊映像回滾只寫
   `watchSeconds` 會撞約束丟心跳），舊碼寫的不一致列寫入時
   正規化、換版後補修 UPDATE 清零，等式 CHECK 留後續 migration。
5. **B-2 合併規則（已完成）**：`watchSeconds = GREATEST(measured,
   estimated)`；心跳只累加 measured（每日上限只算實測）、
   chat 重算只更新 estimated；`source` 改導出標示；足跡卡
   標示可能含推估。
6. **B-3 lifetime/summary 純重算（未完成）**：目前維持增量同步
   與讀取面 GREATEST。先離峰跑受控全量重算清歷史偏高、對帳
   偏高歸零後，再移除增量維護並拿掉 GREATEST。
7. **B-4 清理（部分完成）**：`source` 已改導出標示；等式 CHECK
   與正規化片段移除待新版穩定後後續 migration；對帳 job 為
   長期監控（含拆欄不一致筆數，不計入 drift）。

## 5. 定案（2026-12-27 使用者指示直接修，依建議選項；事後可改）

1. **同日 chat 估算 vs extension 實測以誰為準？**
   選項：實測優先（現況取代語意）／取較大／區間聯集（需存區間，成本高）。
   **定案：取較大**（`MAX(measured, estimated)`）——實測只涵蓋有開
   extension 的時段，估算涵蓋聊天時段，取大最不低估；聯集最準但要存
   區間且 chat 區間本身是估算，效益有限。
2. **歷史總數可否下降？**（修正高估時 lifetime 變小，使用者看得到）
   **定案：允許，但只透過 C-2 受控全量重算**、並先看對帳數字規模
   再執行；日常增量維持只升不降。既有例外：聊天重算下修同步
   以 SUM(daily) 精確覆寫，歷史偏高部分會一併下降（保留現行）。
3. **舊 `source` 標籤處理**：`'chat'`（0 秒列）與 `'message'`（估算）
   在 B 拆欄後如何歸類/退場。**定案：回填 `extension`→measured、
   其餘（含 chat）→estimated**（source 後加、早期 chat 列可能有
   秒數）；`source` 改導出值（有 measured 標 extension、已推算
   標 message、建列未重算標 chat），不再作為寫入判斷依據
   （正規化舊列時除外）。
4. **清訊息是否刪推算時數？**（現況：清除標記當天 GREATEST 保留估算；
   隱私清除另有規則，見 `viewer-privacy.controller.ts` 註解）
   **定案：維持現況**（時數是行為彙總、非訊息內容，清除標記當天
   推算只升不降）。
5. **多頻道同時觀看計法**：同一時間開兩個頻道，兩邊都計滿（現況）
   或要去重/折半？**定案：維持現況（各頻道獨立計）**，去重需跨頻道
   區間運算且與「對該頻道的忠誠度」語意不符。
6. **UI 是否標示估算/實測？**（如「約 X 小時（推估）」）
   **定案：足跡總時數卡標示「可能含依聊天訊息推估的時數」**
   （靜態文案，不改 API；來源比例留待日後），列表維持單一數字。

## 6. 對帳防護（已上線）

`backend/src/jobs/watch-time-reconciliation.job.ts`：每日台北時間 06:10
（lifetime 每日 job 之後）唯讀比對 lifetime、summary 與
`FLOOR(SUM(daily.watchSeconds)/60)`，統計偏高/偏低筆數與最大差異
（容忍 1 分鐘 floor 誤差），另查「有訊息但從未重算的已關閉日」筆數
（UM：限 source='chat' 且重算資格相符者，合法 0 秒不算漂移）；
另查拆欄不一致列（`watchSeconds <> GREATEST(measured, estimated)`，
舊碼在 migration 後寫的列；只列入訊息、不計入 drift，補修後
應歸零）。只 log 彙總告警、不改資料、不記 viewer 明文。排程可用
`WATCH_TIME_RECONCILIATION_CRON` 覆寫。
