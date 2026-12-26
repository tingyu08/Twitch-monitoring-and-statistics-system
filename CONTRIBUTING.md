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

程式碼註解與 commit 裡的「第 6 輪審查 XX」是歷次 code review 的
階段編號，每個票號對應一個 commit。票號格式隨輪次演進：

- 輪內編號：單字母或字母+數字（如 `L7`、`H2`、`Z`），註解寫
  「第 N 輪審查 L7」；這類編號**沒有對應 commit**，只能靠
  註解上下文與該輪的修復 commit 群找。
- 階段票號：第 4 輪後段起為兩字母（如 `review-r4-AF`、
  `review-r5-AU`、第 6 輪的 `BQ`、`KT`、`UL`），commit 前綴
  `fix(review-rN-XX): …`；第 6 輪兩字母用完後改三字母
  （如 `ADI`、`ADR`）。另有帶子編號的（如 `AI-1`）。
- rescore 扣分項編號（如 `#86`、`DOC-2`、`SEC-4`、`TYP-5`）：
  評分報告的扣分清單編號，commit 說明會標 `rescore-2 #86` 等；
  同一扣分項可能跨多個票號逐步修完，不要把 `#86` 當單一 commit 查。

查法（票號換成要找的）：

```bash
git log --oneline --grep="review-r6-BQ"   # 找該票號的 commit（輪次/三字母同理，如 review-r4-AF、review-r6-ADI）
git show <commit>                          # 看當時的修法與說明
grep -rn "審查 BQ" backend/src frontend/src  # 找註解提到的不變式
```

註解只保留現行不變式（為什麼這樣寫、改掉會壞什麼），歷史過程以
git log 為準，不要在註解裡累積流水帳。重大決策另記
[`docs/adr/`](./docs/adr/README.md)；使用者可見變更記
[`CHANGELOG.md`](./CHANGELOG.md)。

## 其他約定

- 後端只能跑**單一實例**（cron 無跨實例 leader lock，見
  [`deploy/vps/README.md`](./deploy/vps/README.md)）。
- schema 變更要附 Prisma migration；部署不會自動跑 migration，
  有未套用 migration 時部署會中止（見 deploy 文件）。
- 不要提交 `.env`、token 或匯出資料；安全問題請看
  [`SECURITY.md`](./SECURITY.md)，不要開公開 issue 貼細節。
