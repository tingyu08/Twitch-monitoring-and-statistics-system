# VPS 部署

- `deploy_entry.sh`：SSH forced command 的入口腳本，安裝在 VPS 的
  `~/bin/twitch-deploy-entry`。從 stdin 收 CI 送來的 git archive tar，解開後
  `docker compose build/up`、健康檢查、觀察期，失敗回滾。所有部署邏輯只在這一份。
- `deploy.sh`：手動重新部署的薄包裝，把 release 目錄打成 tar 餵給已安裝的入口，
  本身不含部署邏輯。
- `__tests__/*.test.sh`：部署守衛 shell 測試（入口腳本、latest-main、
  部署決策、release tar；CI 的 `deploy-scripts` job 會跑）。
- `release_tar.sh`：release tar 清單的唯一來源（tar 輸出到 stdout，含 REVISION、
  排除 `backend/exports`）。ci.yml 的 Deploy step 與 `docker-build` job 共用；
  清單變更要同步 ci.yml「Detect backend changes」的 diff 路徑。
- `image_smoke.cjs`：`docker-build` job 在映像內跑的 smoke test（stdin 餵入，
  不進映像），驗 prune 後相依與 ESM 動態載入。

## 安全模型（第 6 輪審查 CA）

入口腳本是自包含的固定腳本：tar 只當建置來源（資料）解開，**不執行 tar 內任何
腳本，也不會自我更新**。舊版入口會 `exec` tar 內的 `deploy.sh`，而 `deploy.sh`
又會覆寫入口，等於持有部署金鑰（或能改 CI）的人可在 VPS 執行任意 shell 並持久化。

殘餘風險：tar 內的 `Dockerfile` 與 `backend/` 仍會被建置並上線，這是部署本身的
性質；`Dockerfile` 的 `RUN` 只在建置容器內執行，不會在 VPS 主機上執行。

## 人工步驟：安裝／更新入口腳本

**VPS 上既有的 `~/bin/twitch-deploy-entry` 是舊版（會執行 tar 內的 deploy.sh）。**
CI 不再送 `deploy/vps/`，舊入口在下一次部署會因找不到 `deploy.sh` 而失敗（解開
release 之後、動到線上服務之前），所以首次必須人工登入 VPS 安裝新版：

```sh
# 在本機，從已審閱的 main 取出入口腳本並傳到 VPS（用個人帳號，不是部署金鑰）
scp deploy/vps/deploy_entry.sh ubuntu@<VPS>:/tmp/twitch-deploy-entry.new

# 在 VPS 上
diff -u ~/bin/twitch-deploy-entry /tmp/twitch-deploy-entry.new   # 確認內容
install -m 755 /tmp/twitch-deploy-entry.new ~/bin/twitch-deploy-entry
rm /tmp/twitch-deploy-entry.new
sh -n ~/bin/twitch-deploy-entry
```

之後的部署**不會**再更新入口腳本；`deploy_entry.sh` 有任何變更，都要重複上面的
步驟人工更新，CI 也不會因 `deploy/vps/` 變更而觸發部署。

建議一併確認：

- `authorized_keys` 中部署金鑰那行仍是
  `restrict,command="sh /home/ubuntu/bin/twitch-deploy-entry" ssh-ed25519 ...`。
- `~/bin` 與 `~/bin/twitch-deploy-entry` 只有 `ubuntu` 可寫（`chmod 755`/`644`
  以下、擁有者 `ubuntu`）。

## ssh 斷線與部署 log（第 6 輪審查 CM）

CI 的 `deploy-backend` timeout 為 60 分鐘，涵蓋最壞路徑（等部署鎖 30 + 建置 + 健康 3
+ 觀察 1.5 + 健康 3 + 回滾健康 3 分鐘）。若 ssh 仍中途斷線（timeout、runner 中斷），
入口腳本忽略 SIGPIPE/SIGHUP，會繼續跑完健康檢查、觀察期與回滾；CI 端看不到結果時，
到 VPS 查 `~/twitch-deploy.log`（超過約 1 MB 時輪替成 `.1`）。換上新版之後的
`docker compose up` 等輸出只寫這個 log 檔。

**此行為需要人工把新版 `deploy_entry.sh` 安裝到 VPS 才會生效**（步驟同上）。

CI 的 `deploy-scripts` job 會跑 `__tests__/` 下的 shell 測試（deploy_entry、latest-main 守衛、部署決策、release tar），但只驗 repo 內的
版本，不會驗證 VPS 上已安裝的那份。

## 部署前檢查清單（第 6 輪審查 CN）

VPS 上的 `~/twitch/.env`（不在 repo 裡）部署前確認：

- **`TWITCH_CHAT_BOT_STREAMER_ID` 必設**：聊天 bot 使用的實況主 ID（`Streamer.id`，
  該實況主需已登入過、資料庫有有效 token）。未設定時聊天室監聽停用（第 6 輪審查 CI，
  不會借用任何使用者的 token），production 下 `/api/health` 會回 `degraded: true`。
  `degraded` 不影響部署健康檢查（仍回 200），所以漏設不會擋下部署，部署後請確認
  `/api/health` 的 `degraded` 為 `false`。
- production 不要設 `TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN`（production 下本來就會忽略）。
- **refresh token family 上線影響**：舊版 refresh token 一律拒絕，
  access token 最長約 1 小時到期後換發被拒，使用者會陸續被登出需重新
  登入（不是部署當下同時登出），上線前先預告。
- **回滾注意**：新版 Twitch token 密文帶 `v1:<金鑰指紋>:` 前綴，
  舊版程式解不了；新版上線後登入/刷新過的 token 在回滾後不可用，
  需重新登入。回滾不是無痛切換，先評估再退版。
- **env 設錯會偽裝成 migration 問題**：env 嚴格欄位非法時，換版前
  一次性檢查容器會失敗，log 顯示未套用 migration 或檢查失敗，
  真正原因看 `~/twitch-deploy.log` 內的 env 驗證錯誤，先修 env 再部署。
- `EXCHANGE_CLIENT_IP_SECRET` 若有設，VPS 與 Vercel 必須同值
  （exchange 限流以客戶端 IP 計數的共用密鑰）；未設時以來源 IP 計數
  且 production 啟動會 warn。

## 手動重新部署

```sh
sh deploy/vps/deploy.sh             # 重新部署 ~/twitch-release（上一次收到的內容）
sh deploy/vps/deploy.sh /path/dir   # 部署指定目錄
```

`deploy.sh` 需從 repo checkout 執行（VPS 上的 `~/twitch-release` 不再包含它）。

## CI 只部署 main 最新提交（第 6 輪審查 CE／CF）

`deploy-backend` job 的「Ensure commit is latest main」步驟會比對遠端 main 與本 run
的提交，不同就略過部署（防止重跑舊 run 或部署順序顛倒造成降版）。略過時 run 仍顯示
成功，但會出現 **`未部署（非 main 最新提交）` warning** 並寫入 run 摘要。

邊界情況：提交 A 的 CI 綠、較新的提交 B 的 backend CI 失敗 → B 不部署、A 被略過，
**線上停在 A 之前的版本**。看到上述 warning 時請人工確認：

1. 到 Actions 查看 main 最新提交的 run：仍在跑就等它結束；成功且已部署則無需處理。
2. 若最新提交的 backend CI 失敗：修正後推新提交（或 revert 有問題的提交），
   新提交的 run 通過後會自動部署，A 的變更一併上線。
3. 不要重跑 A 的 run 來強制部署，守衛會再次擋下；急需上線時先讓 main 回到可通過 CI
   的狀態，再在 main 上 `workflow_dispatch` 觸發。


## 追蹤摘要待刷新狀態（NG）

未啟用 Redis 時，待刷新狀態存於 `FOLLOW_SYNC_STATE_PATH` 指向的檔案。
部署重建容器會丟棄容器內檔案，請在 compose 為該路徑掛具名 volume，例如：

```yaml
environment:
  FOLLOW_SYNC_STATE_PATH: /data/follow-sync-maintenance-state.json
volumes:
  - follow-sync-state:/data
```

## 容器非 root（UK，待 VPS 確認後才改 Dockerfile）

後端容器目前以 root 執行。改 `USER node`（uid 1000）前必須先確認 volume
權限：執行期只寫匯出目錄（`EXPORT_STORAGE_PATH`，預設 `/src/exports`）與
追蹤狀態檔（`FOLLOW_SYNC_STATE_PATH`，預設 `/src/tmp`，compose 範例掛
`/data`）。若掛載目錄 uid 1000 不可寫，啟動與健康檢查仍會全綠（不會自動
回滾），但狀態檔寫入失敗、匯出失敗、過期 ZIP 刪不掉（個資留在磁碟）。
推上 main 會自動部署，文件前置步驟擋不住，所以順序不可顛倒：

1. 查現行掛載與 user：`docker inspect -f '{{json .Mounts}} {{.Config.User}}' twitch-backend`
2. 用現有 root 容器改權限（路徑換成實際掛載點）：
   `docker exec -u 0 twitch-backend chown -R 1000:1000 /data`
3. 用現行映像試寫：
   `docker compose run --rm --no-deps -T -u 1000:1000 twitch-backend sh -c 'touch /data/.w && rm /data/.w'`
   （匯出目錄若有掛載也要試寫；另試以 node 身分跑 `npx prisma migrate status`。）
4. 通過後才改 Dockerfile（YX 多階段建置後，放在 runtime stage 內、
   COPY 之後、CMD 之前；放進 build stage 會靜默無效）並推 main：

   ```dockerfile
   RUN mkdir -p exports tmp /data && chown node:node exports tmp /data
   USER node
   ```

   程式碼不 `COPY --chown`，留給 root 擁有，執行身分才改不了。
5. 上線後再 chown 並試寫一次，處理空窗期 root 建立的檔案。

compose 不要加 `user:`（回滾只換映像，舊映像會變成以 1000 執行而寫不了
`/src`）；緊急時可暫設 `user: "0:0"` 退回 root。

## 未套用 migration 會中止部署

部署**不會**自動跑 migration。入口腳本在換版前用新映像一次性容器
檢查未套用 migration（`migration-guard`）：有未套用、或檢查本身失敗，
就中止部署——舊容器不動、`latest` 標籤與 src 還原舊版，log 會印
`pending migrations: ...` 與套用指令。處理方式：

1. 先備份 DB，確認 migration 內容可套用。
2. 依 log 印的指令套用（掛新 release 的 prisma 目錄，不要用舊目錄，
   否則誤報無待套用）：
   `docker compose run --rm --no-deps -v <release>/backend/prisma:/src/backend/prisma:ro -w /src/backend <service> npx prisma migrate deploy`
3. 套完再重新部署（重跑 CI 或手動重新部署）。

所以 schema 變更的提交推上 main 後、migration 套用前，後續部署都會
被擋下，這是預期行為，不要繞過檢查直接 `docker compose up` 新映像。

## 入口腳本版本比對（sha256）

入口腳本需人工安裝、CI 無法驗證 VPS 上那份。每次部署 log 第一行會印
`開始部署 <revision>（入口腳本 sha256:<前 12 碼>）`，CI 也會印 repo 版
`deploy_entry.sh` 的 sha256 前 12 碼。兩者不一致就是 VPS 上還是舊版：
依「人工步驟：安裝／更新入口腳本」重裝後再部署。`deploy_entry.sh`
有任何變更都要重複人工更新，否則新行為（例如 migration 中止檢查）
不會生效。

## 後端單實例（cron 無 leader lock）

後端目前僅支援**單一實例**：多數 cron job 只靠程序內 `isRunning`
旗標防重入，沒有跨實例 leader lock；`ENABLE_DISTRIBUTED_MODE` 的
分散式鎖只協調聊天監聽，不涵蓋 cron。開第二個實例會讓排程重複執行
（快照、聚合、清理等）。啟動時若 `BACKEND_INSTANCE_COUNT` 宣告 > 1
或開了分散式模式，`startAllJobs` 會寫 error/warn log 提醒；
要水平擴充前必須先為 cron 加 leader lock。
