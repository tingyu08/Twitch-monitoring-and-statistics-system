# ADR-0001：後端單實例、migration 人工套用、CI 只部署 main 最新提交

- 狀態：已決策（2026-12-26 補記既有作法，非新決策）
- 相關：`deploy/vps/README.md`、`docs/guides/ci-and-deployment-notes.md`、
  `backend/prisma/migrations/README.md`

## 背景

後端（Express + Prisma + PostgreSQL）跑在單台 VPS 的 Docker，
前端在 Vercel。cron job 只靠程序內 `isRunning` 旗標防重入，
沒有跨實例 leader lock；schema 變更若由部署自動執行，
destructive migration 會在無人確認下套用到正式資料。

## 決策

1. **後端只跑單一實例**。啟動時 `BACKEND_INSTANCE_COUNT > 1`
   明確拒絕啟動 cron（API 照常、health degraded；auto-join
   例外），開啟分散式模式只寫 warn；守衛只靠宣告，沒宣告的
   第二個實例偵測不到。水平擴充前必須先為 cron 加 leader
   lock（聊天監聽的分散式鎖不涵蓋 cron）。
2. **部署不自動跑 migration**。`deploy_entry.sh` 換版前檢查
   未套用 migration，有就中止部署（舊容器不動）；人工先
   備份、套用、再重新部署。回滾只換映像，不倒回 schema。
3. **CI 只部署 main 最新提交**。非最新提交的 run 略過部署
   並發 warning，避免重跑舊 run 造成降版；入口腳本不由
   CI 更新，變更須人工安裝到 VPS 並以 sha256 比對。
4. **入口腳本不執行 tar 內任何腳本**，tar 只當建置來源，
   避免部署金鑰變成任意 shell 執行入口。

## 後果

- schema 變更上線是兩段式（先 migration、後部署），順序
  顛倒會被守衛擋下，屬預期行為，不要繞過。
- 單實例是可用性與吞吐的上限；VPS 故障即後端全停，
  還原步驟見 `deploy/vps/README.md`「DB 備份與還原」與事故處理。
- 部署入口與 compose、`.env` 只存在 VPS，repo 內只有
  範本（`deploy/vps/docker-compose.example.yml`）；
  備份腳本已備（`deploy/vps/backup.sh`），VPS 是否啟用與
  演練待使用者確認，文件不假裝已驗證。
