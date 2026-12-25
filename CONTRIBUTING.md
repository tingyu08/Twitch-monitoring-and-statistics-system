# Contributing

## 開發環境

- Node.js `^20.19.0 || >=22.12.0`（CI 用 22），根目錄 npm workspaces：`backend`、`frontend`、`extension`。
- 快速開始、環境變數與資料庫初始化見 [`README.md`](./README.md)；
  各 package 的指令見 [`AGENTS.md`](./AGENTS.md)。

## 提交前檢查

改到哪個 package 就跑哪個的檢查，至少：

```bash
cd backend && npx tsc -p tsconfig.test.json && npm run lint && npm test
cd frontend && npx tsc --noEmit && npm run lint && npm test
```

格式用 Prettier（`.prettierrc`：雙引號、分號、寬 100）。commit message
用繁體中文；審查修復沿用 `fix(review-r6-XX): …` 前綴。

## 審查票號怎麼查

程式碼註解與 commit 裡的「第 6 輪審查 XX」（XX 為兩字母票號，如 `BQ`、
`KT`）是歷次 code review 的階段編號，每個票號對應一個 commit：

```bash
git log --oneline --grep="review-r6-BQ"   # 找該票號的 commit
git show <commit>                          # 看當時的修法與說明
grep -rn "審查 BQ" backend/src frontend/src  # 找註解提到的不變式
```

註解只保留現行不變式（為什麼這樣寫、改掉會壞什麼），歷史過程以
git log 為準，不要在註解裡累積流水帳。

## 其他約定

- 後端只能跑**單一實例**（cron 無跨實例 leader lock，見
  [`deploy/vps/README.md`](./deploy/vps/README.md)）。
- schema 變更要附 Prisma migration；部署不會自動跑 migration，
  有未套用 migration 時部署會中止（見 deploy 文件）。
- 不要提交 `.env`、token 或匯出資料；安全問題請看
  [`SECURITY.md`](./SECURITY.md)，不要開公開 issue 貼細節。
