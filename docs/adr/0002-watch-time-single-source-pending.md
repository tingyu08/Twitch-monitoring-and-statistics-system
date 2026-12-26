# ADR-0002：觀看時數單一來源

- 狀態：**已決策**（2026-12-27 使用者指示待決事項直接修，
  依方案文件建議選項定案並實作拆欄合併；B-3 待全量重算後）
- 詳細方案：[`../technical/watch-time-single-source.md`](../technical/watch-time-single-source.md)
  （含 C 階段與 B-1/B-2 完成進度、§5 定案）

## 背景

觀眾觀看時數目前有三份儲存（daily / lifetime / summary）
與多個寫入者（extension 心跳實測、chat 推算、訊息 flush、
隱私清除），讀取面也不一致（列表取三者 GREATEST，足跡／
徽章只讀 lifetime）。方案文件建議「先 C 後 B」：先收斂
寫入，再把 daily 拆 measured/estimated 欄作為唯一權威、
lifetime/summary 改由 SUM(daily) 重算。C 階段的 C-1
（chat 上修同步）與 C-3（重算佇列落 DB）已完成，
B 階段已實作拆欄合併（B-1/B-2），B-3 待全量重算後。

## 決策（方案文件 §5 六項，摘要）

1. 同日有效值取較大 `MAX(measured, estimated)`。
2. 歷史總數下降僅受控全量重算時允許（聊天重算下修同步為既有例外）。
3. 回填 `extension`→measured、其餘→estimated；`source` 改導出標示。
4. 清除訊息保留推算時數。
5. 多頻道各計、不去重。
6. 足跡總時數卡標示可能含推估（靜態文案）。

## 後果

- daily 為唯一權威來源；lifetime/summary 仍增量同步、讀取面
  GREATEST 未拿掉，待離峰全量重算清歷史偏高後完成 B-3。
- 等式 CHECK 待新版穩定後後續 migration（舊映像回滾相容）。
- 每日唯讀對帳 job 長期監控（含拆欄不一致筆數）。
