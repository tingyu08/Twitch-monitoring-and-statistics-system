# Changelog

本檔自 2026-12-26 起維護（第 6 輪審查 ADR，rescore-2 #98）。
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
- 架構決策紀錄目錄 `docs/adr/`、資料模型圖與排程總表
  （`docs/technical/data-model.md`、
  `docs/technical/scheduled-jobs.md`）。

### Changed

- 文件現況標示：`docs/planning/`、`docs/epics/` 與部分
  `docs/technical/` 歷史文件加上「歷史／已取代／現行」標頭，
  現行狀態以 `PROJECT-STATUS.md` 現況摘要為準。

## 維護規則

- 改到使用者可見行為、部署／維運步驟或資料格式的提交，
  在同一提交把條目加到 Unreleased 對應分類。
- 發布（推上 main 並確認部署完成）後，把 Unreleased 內容
  移到以日期為標題的段落，標明線上 commit（REVISION）。
- 待使用者拍板的事項（LICENSE、GDPR 同意流程、觀看時數
  單一來源等）不要寫成本檔的已完成變更；現況見
  `PROJECT-STATUS.md` 待使用者事項。
