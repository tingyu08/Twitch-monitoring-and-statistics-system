# VPS 部署

- `deploy_entry.sh`：SSH forced command 的入口腳本，安裝在 VPS 的
  `~/bin/twitch-deploy-entry`。從 stdin 收 CI 送來的 git archive tar，解開後
  `docker compose build/up`、健康檢查、觀察期，失敗回滾。所有部署邏輯只在這一份。
- `deploy.sh`：手動重新部署的薄包裝，把 release 目錄打成 tar 餵給已安裝的入口，
  本身不含部署邏輯。
- `__tests__/deploy_entry.test.sh`：用假 `docker` 跑入口腳本的 shell 測試（CI 的 `deploy-scripts` job 會跑）
  （`sh deploy/vps/__tests__/deploy_entry.test.sh`）。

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

CI 的 `deploy-scripts` job 會跑 `__tests__/` 下的兩支 shell 測試，但只驗 repo 內的
版本，不會驗證 VPS 上已安裝的那份。

## 部署前檢查清單（第 6 輪審查 CN）

VPS 上的 `~/twitch/.env`（不在 repo 裡）部署前確認：

- **`TWITCH_CHAT_BOT_STREAMER_ID` 必設**：聊天 bot 使用的實況主 ID（`Streamer.id`，
  該實況主需已登入過、資料庫有有效 token）。未設定時聊天室監聽停用（第 6 輪審查 CI，
  不會借用任何使用者的 token），production 下 `/api/health` 會回 `degraded: true`。
  `degraded` 不影響部署健康檢查（仍回 200），所以漏設不會擋下部署，部署後請確認
  `/api/health` 的 `degraded` 為 `false`。
- production 不要設 `TWITCH_CHAT_BOT_DEV_ALLOW_ANY_TOKEN`（production 下本來就會忽略）。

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
