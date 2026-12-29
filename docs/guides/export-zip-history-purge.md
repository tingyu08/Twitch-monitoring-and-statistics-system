> 文件現況：現行（2026-12-29）；歷史尚未改寫，執行完成後更新本文件狀態。

# 匯出檔 git 歷史清除指南

`backend/exports/` 下兩個資料匯出 zip 自 2025-12-17 起存在於公開
repo 的 git 歷史中（現行 HEAD 已移除、目錄已進 `.gitignore`）。
本文件是清除歷史的操作指南：腳本
`scripts/purge-export-zips-from-history.sh` 負責改寫與驗證，
force-push 與 GitHub 端清理由操作者依本清單執行。

**目前狀態：已定案清除，腳本與本文件已備；歷史尚未改寫，
檔案仍可從公開歷史取得。** 在 force-push 與 GitHub 端確認清除
之前，不要宣稱已清除。

## 定案與理由

- 不打開 zip 內容，直接視為疑似個資清除。理由不是「打開會
  擴大暴露」，而是清除與否不取決於內容，代理沒有接觸內容的
  必要，拖延只會延長公開時間。檔名含匯出識別碼片段與時間戳，
  來源是資料匯出功能，足以按疑似個資處理。
- 通報評估需要知道資料類別與當事人，但不必先開 zip：檔名
  的識別碼片段是 viewer id 前綴（見匯出服務的檔名組裝），
  可查資料庫對應帳號（查不到不代表不是個資，帳號可能已刪）；
  欄位可從匯出檔案加入歷史當時的匯出程式推出。仍不足時，
  由 repo 擁有者決定是否離線檢視。
- 評估不要等清除完成才做：疑似個資一事已記載於
  `docs/technical/pending-decisions.md`，「知悉」時點可能早於
  清除執行日。評估範本見文末；**填好的評估不要放進公開 repo**，
  本文件只放空白範本。

## 執行前清單

順序不可顛倒。最大的回染來源是本機既有 clone 與 worktree：
任何一份舊歷史被誤推，匯出檔就會回到遠端。

1. **完成 push 後依三段加 stage4 套用與部署**，然後凍結：
   前 10 支待套 migration 已進 main 並 push（`80145f84`），
   第 11 支恢復界線不在該 SHA 內、隨後續 commit push 進
   main；不需要再推任何分段分支，套用分三段（第三段固定
   部署 `80145f84` 只套前 10 支）、第 11 支以 stage4 部署
   凍結後的 main 單獨補套，不可一次套完（見
   `backend/prisma/migrations/README.md`
   「11 支待套 migration 精確套用順序」）。stage4 部署確認後
   （11 支全套用、`REVISION` 為新版）才凍結並改寫：該節寫死
   第一、二、三段的 commit SHA，先改寫的話新歷史沒有這三個
   commit，準備步驟會失敗。這次凍結涵蓋所有分支，與分段
   期間只凍結 main 的那次不同；到 force-push 與 push 後驗證
   完成前，不再 push、不再開新批次，並暫停會自動 commit/push
   的排程與 agent。期間遠端分支有更新，腳本驗證或
   `--force-with-lease` 會失敗、須重來；誤推舊歷史則會把
   匯出檔帶回遠端。未整合的線性 commit 先用
   `git format-patch` 匯出、改寫後在新 clone 用 `git am`
   搬回（不含 merge commit）；不要逐一 rebase 舊分支。基於
   舊歷史的 open PR（含 Dependabot）先關閉、改寫後再重開，
   否則合併會把匯出檔帶回來。
2. **盤點所有舊歷史副本**：本機 clone、worktree、stash、
   其他機器、備份。改寫後全部刪除並重新 clone，不要試圖
   在舊 clone 上 pull 修復。
3. **備份**：`git bundle create <檔案> --all`。注意 bundle
   本身含有要清除的匯出檔：離線保存、加密、訂刪除期限，
   並記錄刪除完成。
4. **記錄 branch protection / rulesets 現況**，確認 force-push
   的放行方式，push 後還原原設定。
5. **確認沒有待套 migration**：force-push 後 CI 的後端變更
   偵測找不到舊基準 commit 時會走直接部署分支，Vercel 也
   可能重新部署。掛 stage4 專用目錄 `~/twitch-migrate-stage4`
   （含全部 11 支；第三段目錄只有前 10 支，會漏看第 11 支）
   跑 `migrate status`
   （不要用舊映像），顯示 up to date 才可 force-push；仍有
   待套就回第 1 項。
6. **盤點寫死的 commit hash**：`.git-blame-ignore-revs` 與
   文件內的 commit 引用不會自動更新，改寫後依 commit-map
   補一筆修正 commit。VPS 上的 `REVISION` 在下次部署前會
   指向不存在的 SHA，人工回滾要靠 commit-map 對照。
7. 安裝工具：`pip install git-filter-repo`（需支援
   `--sensitive-data-removal`，腳本會先偵測，不支援就停）。

## 執行步驟

先 dry-run（只 clone 與檢查，不改寫）：

```sh
scripts/purge-export-zips-from-history.sh <repo-url> <work-dir>
```

dry-run 會列舉歷史中的匯出路徑：不是預期的 2 個就停；同一
blob 出現在其他路徑也停。兩種情況都先人工確認，不要改腳本
繞過。dry-run 的 clone 含要清除的檔案，不用就整目錄刪除。

確認後用**新的空目錄**執行改寫（腳本不 push）：

```sh
scripts/purge-export-zips-from-history.sh <repo-url> <work-dir-2> --execute
```

腳本要求在終端機輸入綁定當下遠端 main 的確認字串，然後以
`git filter-repo --sensitive-data-removal --invert-paths` 改寫
（保留空 commit，commit message 查追蹤編號的習慣不受影響），
並逐項驗證，任一不符就不印 push 指令：

- 匯出路徑在所有 refs 的歷史中消失、舊 blob 物件不存在；
- main 改寫前後的 tree 相同（匯出檔早已從 main 移除，
  這是最強的防誤刪證據）、各分支 commit 數相同；
- `git fsck` 通過、遠端在改寫期間未被動過。

驗證全過後，腳本逐分支/tag 印出帶 `--force-with-lease` 的
push 指令（不用 `--mirror`）。不再使用的遠端分支直接刪除，
不必改寫。push 前再確認執行前清單第 4、5 項已就緒。

## push 後驗證

1. 全新 clone 遠端，確認匯出路徑與舊 blob 都不存在
   （方法同腳本驗證段），main tree 與改寫前相同。
2. 舊 commit 連結只用 `curl -sI <url>` 看狀態碼確認不可達，
   不要下載內容。GitHub 端物件清除前舊 SHA 可能仍直連，
   見下節。
3. 確認 CI 與部署結果（force-push 會觸發部署，見執行前
   清單第 5 項）。
4. 刪除所有舊 clone、worktree、stash 與 dry-run 目錄，
   重新 clone；備份 bundle 依期限刪除並記錄。
5. 依 commit-map 修正寫死的 hash（執行前清單第 6 項），
   並更新本文件與 `docs/technical/pending-decisions.md`
   的狀態記載。

## Fork、快取與 GitHub 端清理

改寫歷史只清掉本 repo 的 refs，以下副本清不掉或需另外處理：

- [ ] Fork 清單：`gh api repos/<owner>/<repo>/forks`，
      逐一確認 fork 是否含匯出檔歷史；聯絡 fork 擁有者
      刪除或同步改寫（無法強制）。
- [ ] Pull request refs（`refs/pull/*`）推不上去、改寫不到，
      只能請 GitHub Support 處理。
- [ ] GitHub code search 是否仍索引到匯出路徑。
- [ ] Actions artifacts 與 caches 是否含舊 checkout。
- [ ] Releases 是否附帶舊原始碼包。
- [ ] 舊 Vercel 部署的原始碼檢視、VPS 上的舊映像。
- [ ] 第三方程式碼封存站（如 Software Heritage）是否已收錄。

請 GitHub Support 清除 cached views 與 unreachable objects
的申請範本（英文，附上改寫前後的 commit 對照；First Changed
Commit 由 filter-repo 輸出）：

```text
Subject: Request to purge cached views and unreachable objects
         after sensitive data removal

We rewrote the history of <owner>/<repo> to remove sensitive
files that were committed in error, and force-pushed the
rewritten history on <date>. Please purge cached views and
unreachable objects (including pull request refs) so the old
commits are no longer accessible. First changed commit:
<old-sha> -> <new-sha>. Affected paths were under
backend/exports/.
```

Support 是否受理、處理多久都不確定；在確認前，舊 SHA 直連
仍可能取得檔案，這段期間不要宣稱已完全清除。

## 通報評估範本（空白，填寫後勿放公開 repo）

法規條文引用前先查證現行版本，本範本不構成法律意見；
是否通報、是否逾期、控制者身分等結論由 repo 擁有者
（必要時諮詢專業意見）決定。

- 發現經過與知悉時點（含首次記載於待決文件之日）：
- 公開期間：2025-12-17 起，至 GitHub 端確認清除之日：
- 資料類別（由檔名識別碼片段、匯出程式欄位推定，不開 zip）：
- 當事人與筆數、可識別性：
- 可能的取得者（公開 repo；無存取紀錄不等於沒被存取）：
- 已採措施與時間點（移除 HEAD、改寫歷史、force-push、
  Support 申請、fork 聯絡）：
- GDPR 第 33 條（72 小時通報；不通報也要記錄理由）判斷：
- GDPR 第 34 條（高風險才通知當事人）判斷：
- 台灣個人資料保護法第 12 條（查證後通知當事人）判斷，
  並查證 2025 年修正的施行狀態：
- GDPR 是否適用、控制者是誰：
- 結論與後續追蹤：

## 殘餘風險

Fork、既有 clone 與第三方封存無法收回；GitHub 清除物件前
舊 SHA 仍可能直連。防再犯守衛（CI 檢查匯出檔被提交、
`.gitignore` 忽略匯出檔名）是偵測不是預防：公開 repo 上
CI 變紅時檔案已經公開。
