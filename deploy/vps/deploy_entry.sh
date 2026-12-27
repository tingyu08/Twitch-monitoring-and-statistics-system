#!/bin/sh
# GitHub 部署金鑰的 SSH forced command：VPS 上 authorized_keys 裡那把金鑰被
# `restrict,command="sh /home/ubuntu/bin/twitch-deploy-entry"` 綁死，不管對方要求
# 執行什麼，都只會跑這支。
#
# 這支是自包含的固定腳本。從 stdin 收 git archive 的 tar（Dockerfile、
# .dockerignore、backend/、REVISION 等），只當「資料」解開與建置；絕不執行 tar 內的
# 任何腳本，也不會自我更新 ~/bin/twitch-deploy-entry。過去版本會 exec tar 內的
# deploy.sh，而 deploy.sh 又會覆寫本入口，等於部署金鑰可執行任意 shell 且可持久化。
# 本檔變更後必須由人工登入 VPS 重新安裝（見 deploy/vps/README.md），部署不會更新它。
#
# VPS 上的配置（不在 repo 裡）：~/twitch/docker-compose.yml、.env、db.env 只存在 VPS，
# 這支只替換映像的建置來源 ~/twitch/src，絕不覆蓋它們。
#
# 流程：先建新映像（舊容器照跑）→ 換上新版 → 健康檢查（/api/health 會實際查資料庫）
# → 觀察期；失敗就換回上一版映像與程式碼，並以非 0 結束讓 CI 變紅。
#
# 注意：沒有自動 migration；schema 變更仍要手動套用，回滾也不會倒回 schema。

set -eu

RELEASE="$HOME/twitch-release"
APP="$HOME/twitch"
SRC="$APP/src"
SERVICE=twitch-backend
IMAGE=twitch-backend
# 啟動時要初始化 EventSub 訂閱與快取預熱，比一般服務慢
HEALTH_SECONDS=${DEPLOY_HEALTH_SECONDS:-180}
# 首次健康後再觀察一段時間，涵蓋 server 延遲啟動的
# token/chat/EventSub/jobs（production jobs 約 60 秒才啟動），期間
# 容器重啟或健康檢查失敗就回滾，而不是已寫 REVISION 才崩。
OBSERVE_SECONDS=${DEPLOY_OBSERVE_SECONDS:-90}

# CI 的 ssh 連線可能在部署中途斷掉（job timeout、runner 中斷）。此後寫
# stdout 會收到 SIGPIPE，sh 預設直接結束 → 已換上新版卻跳過健康檢查／觀察期／回滾。
# 忽略 SIGPIPE/SIGHUP 讓寫入只回傳錯誤；log() 吞掉寫入失敗並同時寫 VPS 上的 log 檔，
# 斷線後仍可從 log 檔追蹤結果。換上新版之後的 docker 輸出也只寫 log 檔（見 run_logged）。
trap '' PIPE HUP
LOG_FILE=${DEPLOY_LOG_FILE:-$HOME/twitch-deploy.log}
# 簡單輪替：超過約 1 MB 就留一份 .1，避免無限增長
if [ -f "$LOG_FILE" ] && [ "$(wc -c <"$LOG_FILE")" -gt 1048576 ]; then
    mv -f "$LOG_FILE" "$LOG_FILE.1" 2>/dev/null || true
fi

log() {
    line="[deploy $(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"
    printf '%s\n' "$line" >>"$LOG_FILE" 2>/dev/null || true
    printf '%s\n' "$line" 2>/dev/null || true
}

# 換上新版之後的指令，輸出只寫 log 檔，不經 ssh stdout；
# 避免斷線時指令本身因 EPIPE/SIGPIPE 失敗而誤判（例如 compose up 誤觸回滾）。
run_logged() {
    "$@" >>"$LOG_FILE" 2>&1
}

healthy() {
    # 用實際時間算截止，docker exec/node 啟動耗時也計入（只累加 sleep 會低估）
    deadline=$(( $(date +%s) + HEALTH_SECONDS ))
    while [ "$(date +%s)" -lt "$deadline" ]; do
        if docker exec "$SERVICE" node -e \
            "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) /* 與 server 預設一致，空字串視同未設 */ + '/api/health', { signal: AbortSignal.timeout(5000) })
               .then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" \
            >/dev/null 2>&1; then
            return 0
        fi
        sleep 5
    done
    return 1
}

container_fingerprint() {
    docker inspect -f '{{.State.StartedAt}} {{.RestartCount}}' "$SERVICE" 2>/dev/null || echo "unknown"
}

healthy_and_stable() {
    fingerprint_before=$(container_fingerprint)
    healthy || return 1
    log "首次健康檢查通過，觀察 ${OBSERVE_SECONDS} 秒確認延遲啟動任務無崩潰"
    sleep "$OBSERVE_SECONDS"
    fingerprint_after=$(container_fingerprint)
    if [ "$fingerprint_before" != "$fingerprint_after" ]; then
        log "觀察期間容器已重啟（$fingerprint_before -> $fingerprint_after）"
        return 1
    fi
    healthy
}

restore_src() {
    # 新 VPS/災後重建可能沒有 .prev，刪掉 src 即可，不讓 set -e 中斷
    rm -rf "$SRC"
    if [ -d "$SRC.prev" ]; then
        mv "$SRC.prev" "$SRC"
    fi
}

rollback() {
    log "新版健康檢查失敗，回滾到上一版，詳見 VPS ~/twitch-deploy.log"
    # stdout 會進公開 repo 的 CI log，只輸出不含識別資訊的摘要
    # （exit code / RestartCount，只留數字）；正式容器 log 可能帶 viewerId 等，只寫 VPS log 檔。
    summary=$(docker inspect -f '{{.State.ExitCode}} {{.RestartCount}}' "$SERVICE" 2>/dev/null \
        | head -n 1 | tr -cd '0-9 -' | cut -c1-32) || true
    log "容器摘要（ExitCode RestartCount）：${summary:-unknown}"
    # 先收進變數再寫檔，stdout 斷線也不影響回滾
    container_logs=$(docker logs --tail 40 "$SERVICE" 2>&1) || true
    printf '%s\n' "[deploy $(date -u +%Y-%m-%dT%H:%M:%SZ)] 容器最後 40 行 log：" \
        "$container_logs" >>"$LOG_FILE" 2>/dev/null || true
    restore_src
    if docker image inspect "$IMAGE:previous" >/dev/null 2>&1; then
        docker tag "$IMAGE:previous" "$IMAGE:latest"
        # compose up 失敗也繼續走健康檢查與 exit 1，不讓 set -e 中途結束
        run_logged docker compose up -d --no-build --no-deps "$SERVICE" \
            || log "回滾的 compose up 失敗"
        if healthy; then
            log "已回滾，上一版運作正常"
        else
            log "回滾後仍不健康，需要人工處理"
        fi
    else
        log "沒有上一版映像可回滾，需要人工處理"
    fi
    docker image prune -f >/dev/null 2>&1 || true
    exit 1
}

# tar 只當資料解開。repo 內沒有 symlink，出現就拒收，
# 避免 symlink 把後續檔案導到 release 目錄以外。
extract_release() {
    rm -rf "$RELEASE.tmp"
    mkdir -p "$RELEASE.tmp"
    tar -x --no-same-owner -C "$RELEASE.tmp"
    if [ -n "$(find "$RELEASE.tmp" -type l -print -quit)" ]; then
        log "release 內含 symlink，拒絕部署"
        rm -rf "$RELEASE.tmp"
        exit 1
    fi
    # 先在 tmp 驗證 REVISION 完整性，通過才換掉上一份完整 release，
    # 截斷的 tar 不蓋掉手動重新部署用的舊版
    revision=$(head -n 1 "$RELEASE.tmp/REVISION" 2>/dev/null || true)
    if ! printf '%s' "$revision" | grep -Eq '^[0-9a-f]{40}$'; then
        log "REVISION 格式不符，release 可能不完整，拒絕部署"
        rm -rf "$RELEASE.tmp"
        exit 1
    fi
    rm -rf "$RELEASE"
    mv "$RELEASE.tmp" "$RELEASE"
}

main() {
    # 和同機的 StockwiseAI 共用同一把部署鎖：2C2G 的機器同時建兩個映像容易記憶體不足，
    # 兩次 push 接連觸發時也會排隊，不會有兩個部署同時動同一份檔案
    exec 9>"$HOME/.stockwise-deploy.lock"
    log "等待部署鎖"
    flock -w 1800 9 || { log "等不到上一次部署結束，放棄"; exit 1; }

    extract_release

    # REVISION 完整性已在 extract_release 於 tmp 驗證。
    # 入口需人工重裝，log 出自身 sha256 前 12 碼與 CI 印的 repo 版比對，
    # 漏裝舊版時能從 log 看出來（CI 無法驗證 VPS 上那份）
    entry_sha=$(sha256sum "$0" 2>/dev/null | cut -c1-12) || entry_sha=unknown
    log "開始部署 $revision（入口腳本 sha256:${entry_sha:-unknown}）"

    cd "$APP"

    rm -rf "$SRC.prev"
    # SRC 不存在（新 VPS/災後重建）時不 mv，避免 set -e 無 log 結束
    if [ -d "$SRC" ]; then
        mv "$SRC" "$SRC.prev"
    else
        log "SRC 不存在，視為首次部署"
    fi
    mkdir -p "$SRC"
    # cp/tag 失敗（磁碟滿等）要還原 src 並寫 log，否則 set -e 直接結束，
    # 下次部署會刪掉完好的 src.prev、把殘缺 src 移成新的 .prev
    cp -a "$RELEASE/." "$SRC/" || {
        log "複製 release 失敗，線上版本未變動"
        restore_src
        exit 1
    }

    # previous 取執行中容器映像，不取可能已被重建的 latest
    running_image=$(docker inspect -f '{{.Image}}' twitch-backend 2>/dev/null || true)
    if [ -n "$running_image" ]; then
        docker tag "$running_image" "$IMAGE:previous" || {
            log "標記 previous 映像失敗，線上版本未變動"
            restore_src
            exit 1
        }
    elif docker image inspect "$IMAGE:latest" >/dev/null 2>&1; then
        docker tag "$IMAGE:latest" "$IMAGE:previous" || {
            log "標記 previous 映像失敗，線上版本未變動"
            restore_src
            exit 1
        }
    fi
    log "建置新映像（舊容器照常服務）"
    # base 已釘 digest，--pull 只確保釘住的 digest 有拉下來，
    # 不會換到更新的 base；apt 層在 base 與指令不變時沿用
    # build cache。安全修補靠更新 Dockerfile 的 tag+digest。
    if ! docker compose build --pull "$SERVICE"; then
        log "建置失敗，線上版本未變動"
        # 建置收尾失敗（例如 ssh 斷線致 docker CLI 寫 stdout 失敗）時
        # daemon 可能已把 latest 指到新映像；比照下方中止路徑還原標籤，
        # 避免日後人工 compose up 換上未過 migration/健康檢查的新版。
        if docker image inspect "$IMAGE:previous" >/dev/null 2>&1; then
            docker tag "$IMAGE:previous" "$IMAGE:latest"
        fi
        restore_src
        exit 1
    fi

    # 換版前用新映像一次性容器檢查未套用 migration，有就中止
    # （舊容器不動），不再讓新碼線上跑到 health 503 才回滾。
    # 入口腳本需人工重裝到 VPS 才生效。
    log "檢查未套用 migration"
    if ! docker compose run --rm --no-deps -T "$SERVICE" node -e "
      const { prisma } = require('./backend/dist/db/prisma');
      const { getPendingMigrations } = require('./backend/dist/utils/migration-guard');
      getPendingMigrations(prisma)
        .then((pending) => {
          if (pending.length > 0) {
            console.error('pending migrations: ' + pending.join(','));
            process.exit(1);
          }
        })
        .catch((e) => { console.error(e); process.exit(1); })
        .finally(() => prisma.\$disconnect());
    " >>"$LOG_FILE" 2>&1; then
        log "有未套用 migration 或檢查失敗，中止部署（舊容器未動）"
        # 中止後 latest/src 已還原舊版，套 migration 須掛新 release 的
        # prisma 目錄，否則舊目錄誤報無待套用。套完再重新部署。
        # 待套清單只寫進本 log 檔，CI 端看不到；檢查失敗也可能是
        # env 設錯，先看上面真正原因。release 目錄含本次送入的
        # 全部 migration，照單一指令套用會一次套完所有待套，
        # 含刪欄刪表等不可逆變更時會跳過分段觀察期，必須先警告。
        log "待套清單見本 log 上方的 pending migrations（檢查失敗也可能是 env 設錯，先看真正原因）"
        log "不要直接一次套完所有待套 migration：含刪欄、刪表等不可逆變更或需分段觀察者，先依 backend/prisma/migrations/README.md 的分段流程用專用目錄分批套用"
        log "確認可一次套完才用：cd $APP && docker compose run --rm --no-deps -v $RELEASE/backend/prisma:/src/backend/prisma:ro -w /src/backend $SERVICE npx prisma migrate deploy"
        if docker image inspect "$IMAGE:previous" >/dev/null 2>&1; then
            docker tag "$IMAGE:previous" "$IMAGE:latest"
        fi
        restore_src
        docker image prune -f >/dev/null 2>&1 || true
        exit 1
    fi

    log "換上新版"
    run_logged docker compose up -d --no-build --no-deps "$SERVICE" || rollback

    healthy_and_stable || rollback

    echo "$revision" > "$APP/REVISION"
    run_logged docker image prune -f || true
    log "部署完成：$revision"
}

main
