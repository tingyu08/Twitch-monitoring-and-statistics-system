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
- CSP 報告收集端點（Report-Only 違規回報）。
- 多項待決策功能的工程準備開關（預設不啟用）：GA 同意閘門、
  同意模式、exchange 強制密鑰、非 root 容器；
  決策點見 `docs/technical/pending-decisions.md`。

### Changed

- Twitch 上游錯誤改映射為 502/429，不再一律 500。
- 狀態變更端點加 CSRF Origin 檢查（`FRONTEND_URL` 須等於實際
  dashboard origin，否則帶 cookie 的寫入會被拒）。
- 宣告多實例（`BACKEND_INSTANCE_COUNT > 1`）時拒絕啟動 cron，
  health 顯示 degraded（後端目前僅支援單實例）。
- 資料匯出涵蓋範圍補齊，移除「完整副本」宣稱。
- 登入逾時與代理上限對齊調整。
- refresh token family 上線後，舊格式 refresh token 一律拒絕，
  全員需重新登入一次（新碼上線後生效）。
- DB 每日備份腳本與 crontab 範例（`deploy/vps/backup.sh`）：
  驗證通過才算完成、保留 14 份、異地複本掛勾；VPS 啟用與
  還原演練待人工執行，見 `deploy/vps/README.md`。
- 隱私政策聯絡信箱改為已公開的作者信箱（原為佔位地址）。
- 補上 MIT `LICENSE` 檔（恢復 README 先前宣稱的授權條款）。
- 觀看時數改拆 measured（實測）/estimated（推算）兩欄取較大，
  足跡卡標示可能含推估，資料匯出加兩欄；待套 migration 與
  全量重算，見 `docs/technical/watch-time-single-source.md`。
- 主動告警預設啟用（log 通道；設 `ALERT_WEBHOOK_URL` https
  URL 後外送，明寫 `ALERT_ENABLED=false` 才關）。
- session 絕對上限預設 30 天、cheer 身分保留 365 天、稽核
  IP 保留 90 天、刪帳孤兒頻道清除預設啟用（清除不可逆；
  設 0 或 false 可關，見 pending-decisions）。

## 維護規則

- 改到使用者可見行為、部署／維運步驟或資料格式的提交，
  在同一提交把條目加到 Unreleased 對應分類；純文件變更
  （文件整理、狀態標示）不記。
- 發布（推上 main 並確認部署完成）後，把 Unreleased 內容
  移到以日期為標題的段落，標明線上 commit（REVISION）。
- 待使用者拍板的事項（GDPR 同意流程等）不要寫成本檔的
  已完成變更；現況見
  `PROJECT-STATUS.md` 待使用者事項。
