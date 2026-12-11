#!/bin/sh
# GitHub 部署金鑰的 SSH forced command：VPS 上 authorized_keys 裡那把金鑰被
# `restrict,command="sh /home/ubuntu/bin/twitch-deploy-entry"` 綁死，不管對方要求
# 執行什麼，都只會跑這支。
#
# 第 6 輪審查 CA：這支是自包含的固定腳本。從 stdin 收 git archive 的 tar（Dockerfile、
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
# 第 6 輪審查 BJ：首次健康後再觀察一段時間，涵蓋 server 延遲啟動的
# token/chat/EventSub/jobs（production jobs 約 60 秒才啟動），期間
# 容器重啟或健康檢查失敗就回滾，而不是已寫 REVISION 才崩。
OBSERVE_SECONDS=${DEPLOY_OBSERVE_SECONDS:-90}

log() { echo "[deploy $(date -u +%H:%M:%S)] $*"; }

healthy() {
    elapsed=0
    while [ "$elapsed" -lt "$HEALTH_SECONDS" ]; do
        if docker exec "$SERVICE" node -e \
            "fetch('http://127.0.0.1:8080/api/health', { signal: AbortSignal.timeout(5000) })
               .then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" \
            >/dev/null 2>&1; then
            return 0
        fi
        sleep 5
        elapsed=$((elapsed + 5))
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
    rm -rf "$SRC" && mv "$SRC.prev" "$SRC"
}

rollback() {
    log "新版健康檢查失敗，回滾到上一版"
    docker logs --tail 40 "$SERVICE" 2>&1 || true
    restore_src
    if docker image inspect "$IMAGE:previous" >/dev/null 2>&1; then
        docker tag "$IMAGE:previous" "$IMAGE:latest"
        docker compose up -d --no-build --no-deps "$SERVICE"
        if healthy; then
            log "已回滾，上一版運作正常"
        else
            log "回滾後仍不健康，需要人工處理"
        fi
    else
        log "沒有上一版映像可回滾，需要人工處理"
    fi
    exit 1
}

# 第 6 輪審查 CA：tar 只當資料解開。repo 內沒有 symlink，出現就拒收，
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
    rm -rf "$RELEASE"
    mv "$RELEASE.tmp" "$RELEASE"
}

main() {
    # 和同機的 StockwiseAI 共用同一把部署鎖：2C2G 的機器同時建兩個映像容易記憶體不足，
    # 兩次 push 接連觸發時也會排隊，不會有兩個部署同時動同一份檔案
    exec 9>"$HOME/.stockwise-deploy.lock"
    flock -w 1800 9 || { echo "等不到上一次部署結束，放棄"; exit 1; }

    extract_release

    # 只讀第一行、限制字元，避免把 tar 內任意內容寫進 log 與 REVISION
    revision=$(head -n 1 "$RELEASE/REVISION" 2>/dev/null | tr -cd '0-9a-zA-Z._-' | cut -c1-64)
    [ -n "$revision" ] || revision=unknown
    log "開始部署 $revision"

    cd "$APP"

    rm -rf "$SRC.prev"
    mv "$SRC" "$SRC.prev"
    mkdir -p "$SRC"
    cp -a "$RELEASE/." "$SRC/"

    if docker image inspect "$IMAGE:latest" >/dev/null 2>&1; then
        docker tag "$IMAGE:latest" "$IMAGE:previous"
    fi
    log "建置新映像（舊容器照常服務）"
    if ! docker compose build "$SERVICE"; then
        log "建置失敗，線上版本未變動"
        restore_src
        exit 1
    fi

    log "換上新版"
    docker compose up -d --no-build --no-deps "$SERVICE" || rollback

    healthy_and_stable || rollback

    echo "$revision" > "$APP/REVISION"
    docker image prune -f >/dev/null
    log "部署完成：$revision"
}

main
