# VPS 部署

- `deploy_entry.sh`：SSH forced command 的入口腳本，安裝在 VPS 的
  `~/bin/twitch-deploy-entry`。從 stdin 收 CI 送來的 git archive tar，解開後
  `docker compose build/up`、健康檢查、觀察期，失敗回滾。所有部署邏輯只在這一份。
- `deploy.sh`：手動重新部署的薄包裝，把 release 目錄打成 tar 餵給已安裝的入口，
  本身不含部署邏輯。
- `backup.sh` / `backup.cron.example`：DB 每日備份腳本與 crontab
  範例，人工裝到 VPS 的 `~/bin/twitch-backup`（見「DB 備份與還原」）。
- `__tests__/*.test.sh`：部署守衛 shell 測試（入口腳本、latest-main、
  部署決策、release tar、備份腳本；CI 的 `deploy-scripts` job 會跑）。
- `release_tar.sh`：release tar 清單的唯一來源（tar 輸出到 stdout，含 REVISION、
  排除 `backend/exports`）。ci.yml 的 Deploy step 與 `docker-build` job 共用；
  清單變更要同步 ci.yml「Detect backend changes」的 diff 路徑。
- `docker-compose.example.yml` / `.env.example`：從零建置用的範本
  （非 VPS 現行檔案副本），見下方「從零建置」。
- `image_smoke.cjs`：`docker-build` job 在映像內跑的 smoke test（stdin 餵入，
  不進映像），驗 prune 後相依與 ESM 動態載入。

## 安全模型（第 6 輪審查 CA）

入口腳本是自包含的固定腳本：tar 只當建置來源（資料）解開，**不執行 tar 內任何
腳本，也不會自我更新**。舊版入口會 `exec` tar 內的 `deploy.sh`，而 `deploy.sh`
又會覆寫入口，等於持有部署金鑰（或能改 CI）的人可在 VPS 執行任意 shell 並持久化。

殘餘風險：tar 內的 `Dockerfile` 與 `backend/` 仍會被建置並上線，這是部署本身的
性質；`Dockerfile` 的 `RUN` 只在建置容器內執行，不會在 VPS 主機上執行。

## 人工步驟：安裝／更新入口腳本

VPS 上的 `~/bin/twitch-deploy-entry` 已是自包含的新版：release tar 不含
`deploy/vps/`，會執行 tar 內 `deploy.sh` 的舊版收到就會失敗，而 `80145f84`、
`b150d9c2` 都已部署成功。是否等於 repo 現行版，看部署 log 的 sha256（見
「入口腳本版本比對」）。新 VPS、`deploy_entry.sh` 有變更或 sha256 不一致時，
人工登入 VPS 安裝：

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
步驟人工更新。CI 只有在最近一次實際執行的部署成功、且自該版以來沒有動到
`ci.yml`「Detect backend changes」所列路徑（`backend/`、`Dockerfile`、
`.dockerignore`、根目錄與 frontend/extension 的 `package.json` 等）時才略過
部署；上次部署失敗或結論不明、找不到成功基準、或手動觸發
（`workflow_dispatch`）時，CI 不看路徑直接嘗試部署（仍須 needs 全綠且為
main 最新），所以只改 `deploy/vps/` 也可能觸發部署。手動 tar 部署成功不算
成功基準，不會讓後續 push 略過部署。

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

CI 的 `deploy-scripts` job 會跑 `__tests__/` 下的 shell 測試（deploy_entry、latest-main 守衛、部署決策、release tar、backup），但只驗 repo 內的
版本，不會驗證 VPS 上已安裝的那份。

## 部署前檢查清單（第 6 輪審查 CN）

VPS 上的 `~/twitch/.env`（不在 repo 裡）部署前確認：

- **`TWITCH_CHAT_BOT_STREAMER_ID` 必設**：聊天 bot 使用的實況主 ID（`Streamer.id`，
  該帳號需以 bot 帳號開 `/api/auth/login?mode=bot` 授權過、資料庫有含
  `chat:read` 的有效 token；一般登入沒有 `chat:read`，救不回聊天監聽）。未設定時聊天室監聽停用（第 6 輪審查 CI，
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
- `EXCHANGE_CLIENT_IP_SECRET`：VPS 與 Vercel 必須同值（exchange 限流
  以客戶端 IP 計數的共用密鑰）；未設時以來源 IP 計數且 production
  啟動會 warn。啟用強制（`EXCHANGE_CLIENT_IP_SECRET_REQUIRED=true`）
  的順序：先兩邊設好同值並重新部署前端，登入一次確認後端 log 出現
  驗簽生效訊息，最後才在 VPS `.env` 開 REQUIRED 並重建容器；
  詳見 `docs/technical/pending-decisions.md`。

## 手動重新部署

```sh
sh deploy/vps/deploy.sh             # 重新部署 ~/twitch-release（上一次收到的內容）
sh deploy/vps/deploy.sh /path/dir   # 部署指定目錄
```

`deploy.sh` 需從 repo checkout 執行（VPS 上的 `~/twitch-release` 不再包含它）。

CI 部署閘門包含 frontend/e2e/e2e-fullstack 且無 bypass；真緊急、
CI 紅燈一時修不好又必須上線後端時，用個人 SSH 手動餵 tar 給入口：
本機 `sh deploy/vps/release_tar.sh > /tmp/release.tar`，再
`ssh ubuntu@<VPS> 'sh ~/bin/twitch-deploy-entry' < /tmp/release.tar`
（指令已明確呼叫入口，部署鎖與入口檢查照常生效；forced command 只綁部署金鑰，個人 SSH 不受其限制）。事後仍要修好 CI 紅燈，
否則下一次自動部署繼續被擋。

部署不是 main 最新版的中間段 commit（例如 migration 分段套用
期間）也走手動 tar，但不要照上面指令自己組：段名與 SHA 必須
成對、tar 要驗 `REVISION`，一律照
`backend/prisma/migrations/README.md`「每段共通步驟」做
（該節現有各段已全部完成、不要重跑，有新的分段才用）。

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

心跳 buffer WAL（`HEARTBEAT_BUFFER_STATE_PATH`，已回 200 的心跳落盤、
強制終止後下次啟動復原）同理：未設時用 `FOLLOW_SYNC_STATE_PATH`
同目錄（上例即 `/data/heartbeat-buffer-wal.jsonl`），兩者都未設才用
容器內 `cwd/tmp`——只撐得過同一容器原地重啟（如 OOM），部署重建
容器會遺失。WAL 只支援單一後端實例（與 cron 限制一致）。

## 容器非 root（已定案：預設 node，VPS 親手清單）

非 root 版已隨第三段部署上線；下列部署前步驟的時機已過，
是否已做與部署後驗證（步驟 5）待操作者回報。新 VPS、緊急
退回 root 後重做時仍照此清單。

後端映像預設以 `node`（uid 1000）執行（Dockerfile
`ARG RUNTIME_USER=node`）。執行期只寫匯出目錄
（`EXPORT_STORAGE_PATH`）與追蹤狀態檔/WAL
（`FOLLOW_SYNC_STATE_PATH`、`HEARTBEAT_BUFFER_STATE_PATH`，compose
範例掛 `/data`）。production 啟動前會試寫這些目錄，失敗就退出、
部署健康檢查失敗並自動回滾，不會靜默降級；但回滾後新版上不了線，
所以部署前仍須先完成下列親手步驟（順序不可顛倒）：

1. 查現行掛載與 user：`docker inspect -f '{{json .Mounts}} {{.Config.User}}' twitch-backend`
2. 用現有 root 容器改權限（路徑換成實際掛載點，遞迴含 exports 子目錄）：
   `docker exec -u 0 twitch-backend chown -R 1000:1000 /data`
3. 試寫並以 node 身分驗 prisma：
   `docker compose run --rm --no-deps -T -u 1000:1000 twitch-backend sh -c 'touch /data/.w && rm /data/.w'`
   `docker compose run --rm --no-deps -T -u 1000:1000 -w /src/backend twitch-backend npx prisma migrate status`
4. 部署新版（不需改 compose；不要加 `user:`，回滾舊映像本身是 root）。
   注意 chown 與部署之間的空窗：舊 root 容器新建立的檔案（如 WAL
   以 0600 重建）仍是 root 擁有，新容器讀不到會當空的；盡量在部署
   前最後一刻再 chown 一次，部署後立刻驗證。
5. 部署後驗證：`docker exec twitch-backend id -u` 應為 `1000`；
   再 `docker exec -u 0 twitch-backend chown -R 1000:1000 /data` 處理
   空窗期檔案，並實際觸發一次匯出確認可寫、過期 ZIP 可刪。

緊急退回 root：compose 暫設 `user: "0:0"` 重建容器，或 build.args
設 `RUNTIME_USER: root` 重建映像；事後移除並重做上面步驟。
程式碼刻意不 `COPY --chown`，留 root 擁有，執行身分改不了；
CI docker-build 驗預設映像 uid=1000、可寫目錄可寫、程式碼不可寫，
並驗 root 退回映像可建置。

## 未套用 migration 會中止部署

部署**不會**自動跑 migration。入口腳本在換版前用新映像一次性容器
檢查未套用 migration（`migration-guard`）：有未套用、或檢查本身失敗，
就中止部署——舊容器不動、`latest` 標籤與 src 還原舊版，待套清單
`pending migrations: ...` 只寫進 VPS 的 `~/twitch-deploy.log`
（CI log 看不到）。檢查失敗也可能是 env 嚴格欄位設錯，先看
log 內真正原因。處理方式：

1. 先備份 DB，確認 migration 內容可套用。
2. **不要直接照 log 的單一指令一次套完所有待套 migration。**
   該指令掛 `~/twitch-release`（內容是最後一次送進入入口的
   tar，入口在檢查前就換掉它），待套含刪欄、刪表等不可逆
   變更或需分段觀察者時，照跑會跳過觀察期，要改用專用目錄
   分段套用、分段期間一律不用 `~/twitch-release`，做法比照
   `backend/prisma/migrations/README.md`
   「migration 分段套用順序（三段加 stage4）」。該節的
   stage1 到 stage4 已於 2026-12-30 全部完成（11 支全套、
   目前沒有待套），只供比照，不要重跑：沒有待套時預檢不會
   中止，會直接上線。確認待套清單可一次
   套完（無分段需求）才可用 log 的指令：
   `docker compose run --rm --no-deps -v <release>/backend/prisma:/src/backend/prisma:ro -w /src/backend <service> npx prisma migrate deploy`
   （掛新 release 的 prisma 目錄，不要用舊目錄，否則誤報
   無待套用。）
3. 套完再重新部署（手動 tar，或 main 最新版重跑 CI／
   `workflow_dispatch`；重跑非最新提交的舊 run 會被
   latest-main 守衛略過）。

所以 schema 變更的提交推上 main 後、migration 套用前，後續部署都會
被擋下，這是預期行為，不要繞過檢查直接 `docker compose up` 新映像。

## 入口腳本版本比對（sha256）

入口腳本需人工安裝、CI 無法驗證 VPS 上那份。每次部署 log 第一行先印
`等待部署鎖`，取得鎖並解開 release、驗證 REVISION 後才印
`開始部署 <revision>（入口腳本 sha256:<前 12 碼>）`（等鎖逾時或
release 驗證失敗時不會有這行），CI 也會印 repo 版
`deploy_entry.sh` 的 sha256 前 12 碼。兩者不一致就是 VPS 上還是舊版：
依「人工步驟：安裝／更新入口腳本」重裝後再部署。`deploy_entry.sh`
有任何變更都要重複人工更新，否則新行為（例如 migration 中止檢查）
不會生效。

沒有例外：入口 log 文案已改為先警告不要一次套完所有待套
migration，舊版入口印的單一指令會誤導分段套用；sha256
不一致一律依上方步驟重裝後再部署。

## 後端單實例（cron 無 leader lock）

後端目前僅支援**單一實例**：多數 cron job 只靠程序內 `isRunning`
旗標防重入，沒有跨實例 leader lock；`ENABLE_DISTRIBUTED_MODE` 的
分散式鎖只協調聊天監聽，不涵蓋 cron。開第二個實例會讓排程重複執行
（快照、聚合、清理等）。啟動時若 `BACKEND_INSTANCE_COUNT` 宣告 > 1，
`startAllJobs` 明確拒絕啟動 cron（不排任何排程、API 照常服務、
`/api/health` 回 `degraded: true`），不再只寫 log 照常啟動；
例外是 auto-join-live-channels（維護各程序自己的監聽、不經
`startAllJobs`）與告警評估（在 `startAllJobs` 開頭、拒絕判斷
之前啟動）。開了分散式模式只寫 warn。此守衛只靠宣告：
沒宣告的第二個實例偵測不到。要水平擴充前必須先為 cron 加
leader lock。

## 從零建置（新 VPS／災後重建）

repo 內只有範本，VPS 現行 `~/twitch/docker-compose.yml`、`.env`、
`db.env` 不在 repo；以下依 `deploy_entry.sh` 的假設（服務名
`twitch-backend`、映像 `twitch-backend:latest`、建置來源
`~/twitch/src`、release 在 `~/twitch-release`）從零建立。
現行環境若有反向代理、Redis、埠等差異，以 VPS 現況為準，
不要拿範本直接覆蓋線上檔案。

1. 安裝 Docker 與 compose plugin；建立部署用帳號（範本與入口
   腳本假設 `ubuntu`，換帳號要同步改 `authorized_keys` 的
   forced command 路徑）。
2. 建目錄與設定（密鑰只放 VPS，不進 repo）。範本不在 release
   tar 內（`release_tar.sh` 不含 `deploy/vps/`），先從 repo
   checkout 把 `deploy/vps/docker-compose.example.yml` 與
   `.env.example` 傳到 VPS（例如 `scp` 到 `/tmp`），再：

   ```sh
   mkdir -p ~/twitch/src ~/bin ~/backups
   cp /tmp/docker-compose.example.yml ~/twitch/docker-compose.yml
   cp /tmp/.env.example ~/twitch/.env     # 填入真值，chmod 600
   # db.env：POSTGRES_USER / POSTGRES_PASSWORD / POSTGRES_DB，
   # 密碼須與 .env 的 DATABASE_URL 一致，chmod 600
   ```

   **起後端前，`.env` 必須有四個停用變數**（清單見下方「移除
   停用變數」）。新機還沒有備份，少了它們，後端啟動後第一個
   台北 03:00 就會對還原回來的資料執行不可逆清除。範本已寫好；
   改用另外保管的舊 `.env` 時要逐行核對，備份就緒後保存的那份
   通常已經沒有這四行，要補回去。

3. 取得建置來源：把要部署的 main 提交的 release tar 解到
   `~/twitch/src`（內容為 Dockerfile、backend/、REVISION 等，
   清單見 `release_tar.sh`），或先 `git archive` 同一提交。
4. 起資料庫並初始化 schema。**災後重建且有備份時不要建空
   schema**：先起 db、依下方「DB 備份與還原」還原備份，再從
   第 5 步接續；以下空 schema 步驟只適用全新環境。既有正式 DB
   接 baseline 的步驟見 `backend/prisma/migrations/README.md`，
   不要對有資料的 DB 直接跑：

   ```sh
   cd ~/twitch
   docker compose up -d db
   docker compose build twitch-backend
   docker compose run --rm --no-deps -w /src/backend \
     twitch-backend npx prisma migrate deploy
   ```

   DB session 時區須為 UTC：範本已設 `TZ/PGTZ=UTC`，仍須照
   migrations README「時區」確認 app 角色的 session 時區。
5. 起後端並確認健康：`docker compose up -d twitch-backend`，
   `curl -fsS http://127.0.0.1:8080/api/health` 應回 200。
   全新環境此時 `degraded: true` 是預期的：空 DB 沒有
   Streamer 可填 `TWITCH_CHAT_BOT_STREAMER_ID`。先以聊天 bot 帳號
   開啟 `/api/auth/login?mode=bot` 完成授權（scope 已拆分，一般
   登入沒有 chat:read，聊天監聽起不來）、查出該帳號 `Streamer.id`
   填入 `.env`、重建容器，再確認 `degraded: false`。埠與反向代理依現行環境接。
   另跑下方「移除停用變數」指令區塊的前幾行（兩行 `VARS` 與
   第一個 `printenv`），確認容器內四個停用變數都在；少任何
   一行，先補進 `.env` 並重建容器，不要留到台北 03:00。
6. 安裝部署入口（見上方「人工步驟」）並設定 `authorized_keys`
   forced command；安裝後先 `sha256sum ~/bin/twitch-deploy-entry`
   與 repo 版比對（此時還沒有部署 log 可看）。
   **換了 VPS 就還沒接上 CI**：`.github/workflows/ci.yml` 的
   `deploy-backend` 寫死 `VPS_HOST` 與 `VPS_HOST_KEY`（主機
   公鑰），`vps-production` environment secret `VPS_DEPLOY_KEY`
   是部署私鑰（不要放 repo secret），三者都要
   更新成新機的值；只改 ci.yml 不在後端變更偵測路徑內，
   上次部署成功時該 push 會略過部署，首次部署用
   `workflow_dispatch` 手動觸發驗證（上次部署失敗或結論
   不明時，只改 ci.yml 的 push 也會直接嘗試部署，見上方
   入口腳本段），之後 push main 才會自動部署。
7. 照下方「DB 備份與還原」的啟用清單依序做完，含確認排程
   備份成功過與還原演練一次；沒有演練過的備份不要當成可用
   備份。四個停用變數留到清單第 6 步才移除。

## 人工回滾（部署後發現問題）

自動回滾只涵蓋部署當下的健康檢查／觀察期失敗。部署成功後
才發現問題時，人工回滾到上一版映像（`twitch-backend:previous`
是上次部署時標記的執行中映像，只保留一版）：

先比對映像 ID：`deploy_entry.sh` 在建置與 migration 檢查
**之前**就把執行中映像標成 `previous`，只要壞版上線後又有
一次部署中止（例如 migration 未套），`previous` 就等於壞版
本身，照下面切換是空操作且 health 照樣 200。

```sh
cd ~/twitch
cat REVISION                       # 線上版本，先記錄
docker inspect -f '{{.Image}}' twitch-backend
docker image inspect -f '{{.Id}}' twitch-backend:previous
# 兩者相同 = previous 就是現行壞版，不要切換；改走下方
# 「previous 已被覆蓋」路徑。不同才繼續：
docker tag twitch-backend:latest twitch-backend:bad-$(date -u +%Y%m%d%H%M)
docker tag twitch-backend:previous twitch-backend:latest
docker compose up -d --no-build --no-deps twitch-backend
curl -fsS http://127.0.0.1:8080/api/health
```

注意：

- 回滾只換映像，**不倒回 schema**。若新版已套用 migration，
  舊碼必須能容忍新 schema；不能容忍時不要硬退，先評估修復
  新版或走 DB 還原（會遺失還原點後的資料）。
- 回滾後 `~/twitch/src`、`~/twitch-release` 與 `REVISION`
  仍指向壞版（下次 CI 部署會以新 release 重建 `src`，不受
  影響；但在此之前不要人工 `docker compose build`（會重建
  壞版）、不要無參數跑 `deploy.sh`（會重送壞版），`REVISION`
  也不能再當線上版本依據）。盡快以 revert 提交推上 main，
  讓 CI 部署一致的版本，不要長期停在手動回滾狀態。
- **`previous` 已被覆蓋時**：取舊版提交的 release tar，
  用 `deploy.sh <舊版目錄>` 餵給入口腳本重新部署
  （入口會照常做 migration 檢查與健康檢查；舊碼若不能
  容忍已套用的新 schema，健康檢查會失敗並回滾到壞版，
  此時只能修復新版或走 DB 還原）。
- 新版上線後登入／刷新過的 Twitch token 密文帶 `v1:` 前綴，
  舊版解不了，回滾後該批使用者需重新登入（見部署前檢查清單）。
- 前端回滾用 Vercel 的 deployment rollback，與後端分開評估；
  後端需相容回滾後的前端（或反之）。

## DB 備份與還原

**現況**：repo 已備備份腳本 `backup.sh` 與 crontab 範例
`backup.cron.example`（2026-12-27 定案：每日備份、保留
14 份、異地複本掛勾），但 **VPS 尚未啟用每日備份、還原
未演練**——文件不假裝已有備份，啟用後請回寫本節。
備份失敗目前沒有主動通知，要靠定期看 `~/backups/backup.log`
（或日後接告警通道）。排程備份成功過並演練通過之前，
`~/twitch/.env` 的四個停用變數不要移除；之後必須移除，否則
保留清理一直不執行（啟用清單第 6 步）。

啟用清單（在 VPS 上親手做，依序）：

```sh
# 1. 安裝腳本（deploy/ 不在 release tar 內，人工複製；
#    cron 不可指向 ~/twitch-release 或 ~/twitch/src，
#    部署會換掉那些目錄）
mkdir -p ~/bin ~/backups
cp <repo>/deploy/vps/backup.sh ~/bin/twitch-backup
chmod 700 ~/bin/twitch-backup

# 2. 先手動跑一次，確認備份完成且驗證通過
~/bin/twitch-backup
ls -l ~/backups/auto/

# 3. 異地複本程式（絕對路徑、離機前加密；備份含個資與
#    token 密文）。沒有異地複本時腳本印警告但照常備份，
#    僅本機擋不了整台 VPS 損壞。
# 4. 設定 cron：先 timedatectl 確認主機時區，照
#    backup.cron.example 二選一（台北 01:45，data-retention
#    03:00 刪資料前先備份），crontab -e 貼上。範例的
#    BACKUP_OFFSITE_CMD 預設註解掉，第 3 步的程式裝好並單獨
#    跑通後才取消註解；指到不存在的程式時，腳本一開始就
#    失敗，連本機備份都不會做。
# 5. 確認排程備份成功過（下方「確認排程備份」），再用排程
#    產生的那一份做還原演練（下方「演練」）。兩者都通過才算
#    備份就緒；第 2 步手動跑不會讀 crontab 的設定，成功不
#    代表排程也會成功。
# 6. 移除四個停用變數並重建容器（下方「移除停用變數」）。
#    漏做這步，保留清理會一直不執行，也不會報錯。
# 7. .env、db.env、docker-compose.yml 不在 DB 備份內，
#    另外保管（加密後異地），否則還原後也起不來。
```

**確認排程備份**（貼上 crontab 後，過了下一個台北 01:45 再看）：

```sh
tail -n 20 ~/backups/backup.log
ls -l ~/backups/auto/
```

log 要有這一次的「備份完成：…/auto_<日期>T1745<秒>Z.dump」，
`ls` 也要看得到同一個檔（檔名用 UTC：17:45 是台北 01:45，
日期比台北早一天）；有設異地複本時，還要接著有「異地複本
完成」。log 沒有新內容代表排程沒跑，先查 `crontab -l` 與主機
時區；有錯誤訊息就修好，等下一次排程成功再往下做。

**移除停用變數**（第 5 步的排程備份與演練都通過後才做）：
備份未就緒時，為擋住不可逆清除，`~/twitch/.env` 要設著
這四行（出處為 `backend/prisma/migrations/README.md` 前置
清單第 1 項）：

- `CHEER_IDENTITY_RETENTION_DAYS=36500`
- `PRIVACY_AUDIT_IP_RETENTION_DAYS=36500`
- `ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS=false`
- `ACCOUNT_DELETION_ANONYMIZE_CHANNELS=false`

移除並重建容器後，下一個台北 03:00 就開始清除與匿名化，
無法還原。先照 `docs/technical/pending-decisions.md` #27、
#31 的唯讀查詢核對影響筆數，再執行：

```sh
VARS='CHEER_IDENTITY_RETENTION_DAYS|PRIVACY_AUDIT_IP_RETENTION_DAYS'
VARS="$VARS|ACCOUNT_DELETION_(PURGE_ORPHAN|ANONYMIZE)_CHANNELS"
# 執行中容器的現值。哪個變數沒列出，該項清除就已照預設在跑；
# 若備份還沒就緒，先補設回去並重建容器
docker exec twitch-backend printenv | grep -E "^($VARS)="
# 編輯 ~/twitch/.env 刪掉這四行，再重建容器
# （docker compose restart 不會重讀 .env）
cd ~/twitch && docker compose up -d twitch-backend
# 確認：這次應沒有任何輸出
docker exec twitch-backend printenv | grep -E "^($VARS)="
```

下一個台北 03:00 之後看後端 log 的「保留清理設定」：應為
cheer 身分 365 天、稽核 IP 90 天，孤兒頻道清除與刪帳頻道
匿名化都是啟用；並人工核對各項處理筆數。

腳本行為：DB 名取自 `~/twitch/.env` 的 `DATABASE_URL`
（真還原切換後自動跟隨新 DB），host 不是 compose 服務名
就中止；`pg_dump -Fc` 後驗證目錄含關鍵表資料項並整檔
讀取，截斷或備到空 DB 都判失敗、不留半成品；自動備份放
`~/backups/auto/`，修剪只動該目錄。

手動備份（destructive migration 前、DB 還原前）：放
`~/backups/` 根目錄，自動修剪不會刪它：

```sh
cd ~/twitch
BACKUP=~/backups/twitch_$(date -u +%Y%m%dT%H%M%SZ).dump
docker compose exec -T db sh -c \
  'exec pg_dump -Fc -U "${POSTGRES_USER:-postgres}" -d <db>' \
  > "$BACKUP"
docker compose exec -T db pg_restore -l < "$BACKUP" | head
```

`<db>` 換成 `.env` 的 `DATABASE_URL` 末段 DB 名；不要把
含密碼的連線字串貼進公開 log。

還原分兩種，不要混用：

- **演練**（驗證備份可用，不停機）：只做下面第 2 步還原到
  `twitch_restore_check` 並驗證，驗完刪掉該 DB；不要停後端、
  不要切換 `DATABASE_URL`。
- **真還原**（正式 DB 損壞或資料錯誤）：完整走 1～4 步，
  期間後端停機。

範本的 db 不對外開埠，以下用 `docker compose exec` 在
db 容器內執行（`<user>`／`<db>` 換成 `db.env` 的值）；
DB 在 compose 外時改用 `pg_restore -h <host>` 等對應指令。

```sh
cd ~/twitch
# 1.（真還原）停寫入：停後端（聊天監聽與 cron 一併停）
docker compose stop twitch-backend
# 2. 還原到新 DB 並驗證（演練到此為止）
docker compose exec -T db createdb -U <user> twitch_restore_check
docker compose exec -T db pg_restore --no-owner -U <user> \
  -d twitch_restore_check < <備份檔>
docker compose exec -T db psql -U <user> -d twitch_restore_check \
  -c "SELECT count(*) FROM viewers;" \
  -c "SELECT migration_name FROM public._prisma_migrations ORDER BY started_at DESC LIMIT 5;"
# 3.（真還原）對齊 migration：備份比現行映像舊時，
#    _prisma_migrations 會缺紀錄、health 回 503。切換前先
#    對還原後的 DB 跑 migrate deploy 補齊（或改用備份當時
#    的映像版本），不要直接起現行映像硬闖。補齊時掛哪份
#    prisma 目錄依即將啟動的映像版本選專用目錄：
#    80145f84 用 ~/twitch-migrate-stage3、stage4 之後的
#    版本用 ~/twitch-migrate-stage4（其下 backend/prisma），
#    不要用 ~/twitch-release 一次把後段 migration 也套回去，
#    也不要選 stage1/stage2 目錄（前三段已完成）。
# 4.（真還原）確認無誤後才切換：改 .env 的 DATABASE_URL
#    指向還原後的 DB（或改名互換），再啟動後端查 health。
docker compose up -d twitch-backend
curl -fsS http://127.0.0.1:8080/api/health
```

還原會遺失備份時間點之後的資料（訊息、觀看時數、token
刷新等）；切換前先記錄備份時間點與預估遺失範圍。備份
時間點之後提出的刪帳請求也會消失：切換前從舊 DB 查出
該期間的刪除請求並在新 DB 補執行，不要讓已刪除的個資
因還原復活。還原後
refresh token 可能已過期或已被輪換撤銷，使用者重新登入
屬預期。舊 DB 先保留不要刪，確認新 DB 穩定後再清理。

## 金鑰輪換

輪換前先備份 DB 與現行 `.env`（`cp .env .env.bak-<日期>`，
`chmod 600`）。`.env` 備份含舊金鑰：舊 DB 備份的 token 密文
仍需舊金鑰才能解，備份檔要與 DB 備份同等保管、保留到對應
DB 備份過期為止，不要輪換完成就刪。密鑰不可印出或貼進
公開 log／issue。

- **`VIEWER_TOKEN_ENCRYPTION_KEY`**（Twitch token 密文）：
  不可直接換掉重啟，存量密文會解不開。流程（機制見
  `backend/src/utils/crypto.utils.ts` 與
  `backend/src/scripts/reencrypt-tokens.ts` 檔頭）：
  1. `.env` 設新金鑰為 `VIEWER_TOKEN_ENCRYPTION_KEY`、
     舊金鑰為 `VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS`，
     `docker compose up -d twitch-backend` 重建容器。
  2. 容器內先 dry-run：**首次 dry-run 有待重加密列時 exit
     code 本來就非 0**（印「仍有殘留或失敗列」），這步只看
     「解密失敗 0 列」；有失敗列先處理，不要 `--apply`。
     再 `--apply` 重加密存量，最後 dry-run 確認殘留為 0
     且 exit code 0，才進下一步：
     `docker compose exec twitch-backend node backend/dist/scripts/reencrypt-tokens.js`
     與同指令加 `--apply`。
  3. 移除 `VIEWER_TOKEN_ENCRYPTION_KEY_PREVIOUS`，重建容器，
     查 `/api/health` 與登入是否正常。舊金鑰本身保留在
     `.env` 備份中供舊 DB 備份還原用（見上）。
  - **金鑰外洩時重加密不夠**：外洩的舊金鑰能解任何已取得
    的密文，必須另外撤銷 Twitch token 本身（讓使用者重新
    登入），只換金鑰不能結案。
- **`APP_JWT_SECRET`**：換掉即所有登入 session 失效
  （含擴充功能 token；訊息去重金鑰也由它衍生，輪換後
  短期去重口徑會變），使用者需重新登入；挑離峰、事先
  預告。改 `.env` 後重建容器。
- **`TWITCH_CLIENT_SECRET`**：Twitch 後台產生新 secret 時
  舊的會立即失效（新舊不能並存），所以順序是先備好新值、
  在後台產生後**立刻**改 `.env` 並重建容器，空窗期 OAuth
  登入與 token 刷新會失敗，挑離峰做。疑似外洩時優先輪換
  並檢查後台活動紀錄。
- **`EVENTSUB_SECRET`**：只改 `.env` 重啟不會重建訂閱——
  程式啟動會接續遠端既有訂閱，舊 secret 簽的事件將驗證
  失敗。正確順序：停後端 → 以 Twitch API 刪除遠端既有
  EventSub 訂閱 → 改 `.env` 新 secret → 啟動後端（會以
  新 secret 重新訂閱）→ 確認訂閱建立、開台事件有進來。
- **`EXCHANGE_CLIENT_IP_SECRET`**：VPS 與 Vercel 必須同值，
  兩邊同批更換；不一致期間 exchange 限流計數會失準，後端 log
  會節流 warn 並附缺 header／簽章不符累計數。
- **部署 SSH 金鑰**：新公鑰加進 `authorized_keys`（同樣
  `restrict,command="sh /home/ubuntu/bin/twitch-deploy-entry"`），
  私鑰只放 `vps-production` environment secret（不要放 repo
  secret，CI 的 `deploy-key-scope-check` 會警告），手動觸發一次
  部署並確認「Deploy to VPS」步驟 success 後才移除舊公鑰。
- **DB 密碼**：先在 DB 改角色密碼，再同步 `.env`／`db.env`
  並重建後端容器；順序顛倒會讓後端連不上 DB。

## 事故處理

先看證據再動手：`~/twitch-deploy.log`（部署）、
`docker compose logs --tail 200 twitch-backend`（後端，
可能含 viewerId 等識別資訊，不要貼公開處）、
`curl -s http://127.0.0.1:8080/api/health`（200 但
`degraded: true` 與 503 是不同問題）。

| 症狀 | 先查 | 處理 |
| ---- | ---- | ---- |
| health 503 | log 是否有未套用 migration | 依「未套用 migration 會中止部署」套用後重新部署；不要繞過守衛直接 up 新映像 |
| health 200、`degraded: true` | `TWITCH_CHAT_BOT_STREAMER_ID` 是否設定、聊天 bot token 是否有效、EventSub／背景服務是否啟動失敗、`BACKEND_INSTANCE_COUNT` 是否誤宣告 > 1 導致 cron 被拒絕 | 補設定或讓 bot 帳號開 `/api/auth/login?mode=bot` 重新授權後重建容器；背景服務失敗看容器 log |
| 部署失敗、線上未變 | `~/twitch-deploy.log`、入口 sha256 是否與 repo 版一致 | 入口舊版先人工重裝；migration 中止先判斷是否需分段套用（見「未套用 migration 會中止部署」），不要照 log 單一指令一次套完；建置失敗看 log 內 docker 輸出 |
| 容器反覆重啟 | `docker inspect` 的 ExitCode/RestartCount、容器 log 最後 40 行（自動回滾已寫入部署 log） | env 嚴格欄位設錯會啟動失敗，先核對 `.env`；修不好先人工回滾 |
| DB 連不上 | `docker compose ps`、db 容器 log、磁碟空間 `df -h` | 磁碟滿先清 build cache／舊映像（`docker image prune`，不要刪 `previous`）；DB 損壞走還原流程 |
| 磁碟空間不足 | `df -h`、`docker system df` | 清 build cache 與舊備份；部署只做 `docker image prune`，不清 build cache |
| 疑似密鑰外洩 | 外洩範圍（log、repo、截圖） | 依「金鑰輪換」逐項輪換；加密金鑰外洩另須撤銷 Twitch token；舊 log 若含明文 secret，輪換後再評估清除 log 與保留期 |
| 資料異常（時數／訊息） | 對帳 job log、近期 migration | 不要直接 UPDATE 正式資料；先備份、唯讀盤點，修正方式比照 migrations README 的盤點原則 |

事故後把時間線、根因與處置寫回本檔或 `CHANGELOG.md`；
需使用者拍板的事項（備份機制、保留期等）標明待確認，
不要在事故當下自行決定後寫成既定政策。
