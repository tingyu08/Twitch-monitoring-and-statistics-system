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

票號只寫在 commit message，不寫進程式碼註解（註解只保留現行
不變式：為什麼這樣寫、改掉會壞什麼；`scripts/check-comment-tickets.mjs`
守衛會擋下註解裡的階段代號與全文的明確票號型態，含測試名稱）。歷史過程以 git log
為準，不要在註解裡累積流水帳。

票號格式：commit 前綴 `fix(review-rN-XX): …`（第 N 輪審查的階段
編號，兩字母用完後改三字母，另有帶子編號的）；評分扣分項編號
會標在 commit 說明（如 `rescore-2 #86`），同一扣分項可能跨多個
票號逐步修完，不要把扣分項編號當單一 commit 查。早期輪次的
輪內編號（單字母或字母+數字）沒有對應 commit，只能靠該輪的
修復 commit 群找。

查法（票號換成要找的）：

```bash
git log --oneline --grep="review-r6-BQ"   # 找該票號的 commit
git show <commit>                          # 看當時的修法與說明
```

重大決策另記 [`docs/adr/`](./docs/adr/README.md)；使用者可見
變更記 [`CHANGELOG.md`](./CHANGELOG.md)。

## 其他約定

- 後端只能跑**單一實例**（cron 無跨實例 leader lock，見
  [`deploy/vps/README.md`](./deploy/vps/README.md)）。
- schema 變更要附 Prisma migration；部署不會自動跑 migration，
  有未套用 migration 時部署會中止（見 deploy 文件）。
- 不要提交 `.env`、token 或匯出資料；安全問題請看
  [`SECURITY.md`](./SECURITY.md)，不要開公開 issue 貼細節。
