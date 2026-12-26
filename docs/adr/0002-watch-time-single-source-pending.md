# ADR-0002：觀看時數單一來源

- 狀態：**待決策**（2026-12-26 補記；下列決策未經使用者拍板，
  不可當成已決策實作）
- 詳細方案：[`../technical/watch-time-single-source.md`](../technical/watch-time-single-source.md)
  （第 6 輪審查 UL，含 C-1/C-3 已完成進度與 §5 待決清單）

## 背景

觀眾觀看時數目前有三份儲存（daily / lifetime / summary）
與多個寫入者（extension 心跳實測、chat 推算、訊息 flush、
隱私清除），讀取面也不一致（列表取三者 GREATEST，足跡／
徽章只讀 lifetime）。方案文件建議「先 C 後 B」：先收斂
寫入，再把 daily 拆 measured/estimated 欄作為唯一權威、
lifetime/summary 改由 SUM(daily) 重算。C 階段的 C-1
（chat 上修同步）與 C-3（重算佇列落 DB）已完成，
B 階段未動。

## 待決策（方案文件 §5 六項，摘要）

1. 同日 chat 估算 vs extension 實測以誰為準（建議取較大）。
2. 歷史總數可否因修正高估而下降（建議僅受控全量重算時允許）。
3. 舊 `source` 標籤（`chat` / `message`）在拆欄後如何歸類退場。
4. 清除訊息是否一併刪推算時數（建議維持現況，待確認與
   GDPR 刪除預期一致）。
5. 多頻道同時觀看是否去重（建議維持各頻道獨立計）。
6. UI 是否標示估算／實測。

## 後果（拍板前）

- 不做 B 階段 schema 大改；每日唯讀對帳 job 持續量測
  不一致規模（只 log 不改資料）。
- 拍板後在本篇補上決策與日期，狀態改「已決策」，
  並依方案文件分階段實作（每步獨立 commit）。
