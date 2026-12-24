#!/bin/sh
# 第 6 輪審查 CA：deploy_entry.sh 的 shell 測試，以假 docker 取代真實容器操作。
# 執行：sh deploy/vps/__tests__/deploy_entry.test.sh

set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
ENTRY_SRC="$HERE/../deploy_entry.sh"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

FAILURES=0
pass() { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILURES=$((FAILURES + 1)); }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }

# 假 docker：記錄呼叫，行為由環境變數控制
mkdir -p "$WORK/fakebin"
cat >"$WORK/fakebin/docker" <<'EOF'
#!/bin/sh
echo "$*" >>"$FAKE_LOG"
case "$1 $2" in
  "tag "*) [ "${FAKE_TAG_FAIL:-0}" = 1 ] && exit 1; exit 0 ;;
  "compose run") [ "${FAKE_MIGRATE_FAIL:-0}" = 1 ] && exit 1; exit 0 ;;
  "compose build")
    # 第 6 輪審查 CM：讓 ssh 斷線測試確定在 build 結束前 stdout 已經沒有讀端
    [ -n "${FAKE_BUILD_SLEEP:-}" ] && sleep "$FAKE_BUILD_SLEEP"
    [ "${FAKE_BUILD_FAIL:-0}" = 1 ] && exit 1; exit 0 ;;
  "exec "*) [ "${FAKE_HEALTH:-ok}" = ok ] && exit 0; exit 1 ;;
  # 第 6 輪審查 DE：模擬正式容器 log 含識別資訊，驗證不會出現在 CI（stdout）
  "logs "*) echo "viewerId=viewer-secret-42 login=secret_login"; exit 0 ;;
  "inspect -f")
    case "$3" in
      *ExitCode*) echo "137 3"; exit 0 ;;
      *Image*) echo "sha256:oldimage"; exit 0 ;; # TM
    esac
    n=$(cat "$FAKE_LOG.n" 2>/dev/null || echo 0)
    [ "${FAKE_RESTART:-0}" = 1 ] && n=$((n + 1)) && echo "$n" >"$FAKE_LOG.n"
    echo "2026-01-01T00:00:00Z $n"; exit 0 ;;
esac
exit 0
EOF
chmod +x "$WORK/fakebin/docker"

# VD：假 cp 模擬磁碟滿等複製失敗
cat >"$WORK/fakebin/cp" <<'EOF'
#!/bin/sh
[ "${FAKE_CP_FAIL:-0}" = 1 ] && exit 1
exec /bin/cp "$@"
EOF
chmod +x "$WORK/fakebin/cp"

# 建立測試用的 HOME 與一份 release tar；tar 內放一支會留下記號的 deploy.sh，
# 用來證明入口不會執行 tar 內的腳本
setup() {
    HOME="$WORK/home-$1"
    mkdir -p "$HOME/bin" "$HOME/twitch/src"
    echo old >"$HOME/twitch/src/VERSION"
    cp "$ENTRY_SRC" "$HOME/bin/twitch-deploy-entry"
    PAYLOAD="$WORK/payload-$1"
    mkdir -p "$PAYLOAD/deploy/vps" "$PAYLOAD/backend"
    echo new >"$PAYLOAD/VERSION"
    echo "0123456789abcdef0123456789abcdef01234567" >"$PAYLOAD/REVISION"
    printf '#!/bin/sh\ntouch "$HOME/PWNED"\n' >"$PAYLOAD/deploy/vps/deploy.sh"
    printf '#!/bin/sh\ntouch "$HOME/PWNED"\n' >"$PAYLOAD/deploy/vps/deploy_entry.sh"
    FAKE_LOG="$WORK/docker-$1.log"
    export HOME FAKE_LOG
    unset FAKE_BUILD_FAIL FAKE_BUILD_SLEEP FAKE_HEALTH FAKE_RESTART FAKE_MIGRATE_FAIL \
        FAKE_CP_FAIL FAKE_TAG_FAIL HS
}

run_entry() {
    rc=0
    tar -C "$PAYLOAD" -cf - . | PATH="$WORK/fakebin:$PATH" DEPLOY_HEALTH_SECONDS="${HS:-5}" \
        DEPLOY_OBSERVE_SECONDS=0 sh "$HOME/bin/twitch-deploy-entry" >"$WORK/out" 2>&1 || rc=$?
}

# 1. 成功部署
setup success
run_entry
check "成功部署 exit 0" '[ "$rc" = 0 ]'
check "成功部署寫入 REVISION" '[ "$(cat "$HOME/twitch/REVISION")" = 0123456789abcdef0123456789abcdef01234567 ]'
check "成功部署更新 src" '[ "$(cat "$HOME/twitch/src/VERSION")" = new ]'
check "不執行 tar 內腳本" '[ ! -e "$HOME/PWNED" ]'
check "不自我更新入口" 'cmp -s "$ENTRY_SRC" "$HOME/bin/twitch-deploy-entry"'
check "有 compose build/up" 'grep -q "^compose build --pull" "$FAKE_LOG" && grep -q "^compose up" "$FAKE_LOG"'
# VD：log 印入口 sha256 前 12 碼供與 CI repo 版比對
check "VD log 印入口 sha256" \
    'grep -q "入口腳本 sha256:$(sha256sum "$ENTRY_SRC" | cut -c1-12)" "$WORK/out"'

# 2. 建置失敗：src 還原、不動線上
setup buildfail
export FAKE_BUILD_FAIL=1
run_entry
check "建置失敗 exit 非 0" '[ "$rc" != 0 ]'
check "建置失敗還原 src" '[ "$(cat "$HOME/twitch/src/VERSION")" = old ]'
check "建置失敗不 compose up" '! grep -q "^compose up" "$FAKE_LOG"'
check "TX 建置失敗還原 latest 標籤" 'grep -q "^tag twitch-backend:previous twitch-backend:latest" "$FAKE_LOG"'

# 3. 健康檢查失敗：回滾
setup unhealthy
HS=0
export FAKE_HEALTH=fail
run_entry
check "不健康 exit 非 0" '[ "$rc" != 0 ]'
check "不健康還原 src" '[ "$(cat "$HOME/twitch/src/VERSION")" = old ]'
check "不健康回滾映像" 'grep -q "^tag twitch-backend:previous twitch-backend:latest" "$FAKE_LOG"'
check "不健康不寫 REVISION" '[ ! -e "$HOME/twitch/REVISION" ]'
# 第 6 輪審查 DE：容器 log 只進 VPS log 檔，stdout（CI log）只有摘要
check "不健康 stdout 不含容器 log" '! grep -q "viewer-secret-42\|secret_login" "$WORK/out"'
check "不健康 stdout 有摘要" 'grep -q "ExitCode RestartCount）：137 3" "$WORK/out"'
check "不健康 stdout 指向 VPS log" 'grep -q "詳見 VPS ~/twitch-deploy.log" "$WORK/out"'
check "不健康 VPS log 檔有容器 log" 'grep -q "viewer-secret-42" "$HOME/twitch-deploy.log"'

# 4. BJ 觀察期間容器重啟：回滾
setup restart
export FAKE_RESTART=1
run_entry
check "觀察期重啟 exit 非 0" '[ "$rc" != 0 ]'
check "觀察期重啟回滾" 'grep -q "^tag twitch-backend:previous twitch-backend:latest" "$FAKE_LOG"'

# 5. tar 內含 symlink：拒收、不動 src
setup symlink
ln -s /etc "$PAYLOAD/evil"
run_entry
check "symlink 拒收 exit 非 0" '[ "$rc" != 0 ]'
check "symlink 不動 src" '[ "$(cat "$HOME/twitch/src/VERSION")" = old ]'
check "symlink 不呼叫 docker" '[ ! -e "$FAKE_LOG" ]'

# 第 6 輪審查 CM：模擬 CI 的 ssh 中途斷線：stdout 的讀端立刻關閉，之後寫 stdout 會
# SIGPIPE/EPIPE。入口仍要跑完健康檢查／回滾，並把過程寫進 VPS 上的 log 檔。
run_entry_disconnected() {
    rc=0
    export FAKE_BUILD_SLEEP=1
    # 管線右側立刻關閉 stdin（讀端），左側的 exit code 寫到檔案
    rm -f "$WORK/rc"
    {
        inner=0
        tar -C "$PAYLOAD" -cf - . | PATH="$WORK/fakebin:$PATH" DEPLOY_HEALTH_SECONDS="${HS:-5}" \
            DEPLOY_OBSERVE_SECONDS=0 sh "$HOME/bin/twitch-deploy-entry" 2>&1 || inner=$?
        echo "$inner" >"$WORK/rc"
    } | sh -c 'exec 0<&-; sleep 0'
    rc=$(cat "$WORK/rc" 2>/dev/null || echo missing)
}

# 6. 斷線後成功部署：照常完成並寫入 REVISION
setup disc-success
run_entry_disconnected
check "斷線成功部署 exit 0" '[ "$rc" = 0 ]'
check "斷線成功部署寫入 REVISION" '[ "$(cat "$HOME/twitch/REVISION" 2>/dev/null)" = 0123456789abcdef0123456789abcdef01234567 ]'
check "斷線成功部署寫 log 檔" 'grep -q "部署完成：0123456789abcdef0123456789abcdef01234567" "$HOME/twitch-deploy.log"'

# 7. 斷線後健康檢查失敗：仍要回滾
setup disc-unhealthy
HS=0
export FAKE_HEALTH=fail
run_entry_disconnected
check "斷線不健康 exit 非 0" '[ "$rc" != 0 ]'
check "斷線不健康回滾映像" 'grep -q "^tag twitch-backend:previous twitch-backend:latest" "$FAKE_LOG"'
check "斷線不健康還原 src" '[ "$(cat "$HOME/twitch/src/VERSION")" = old ]'
check "斷線不健康回滾後再 compose up" '[ "$(grep -c "^compose up" "$FAKE_LOG")" = 2 ]'
check "斷線不健康 log 檔記錄回滾" 'grep -q "回滾到上一版" "$HOME/twitch-deploy.log"'

# 8. 第 6 輪審查 LV：缺 REVISION（tar 截斷）拒絕部署、src 不變
setup no-revision
rm "$PAYLOAD/REVISION"
run_entry
check "缺 REVISION exit 非 0" '[ "$rc" != 0 ]'
check "缺 REVISION src 不變" '[ "$(cat "$HOME/twitch/src/VERSION")" = old ]'
check "缺 REVISION 無 src.prev" '[ ! -e "$HOME/twitch/src.prev" ]'
check "缺 REVISION 不 build" '! grep -q "^compose build" "$FAKE_LOG" 2>/dev/null'

# 9. REVISION 非 40 碼 hex 拒絕部署
setup bad-revision
echo "abc123" >"$PAYLOAD/REVISION"
run_entry
check "REVISION 格式不符 exit 非 0" '[ "$rc" != 0 ]'
check "REVISION 格式不符 src 不變" '[ "$(cat "$HOME/twitch/src/VERSION")" = old ]'

# TC：未套用 migration 中止
setup migratefail
export FAKE_MIGRATE_FAIL=1
run_entry
check "migration 未套用 exit 非 0" '[ "$rc" != 0 ]'
check "migration 未套用不 compose up" '! grep -q "^compose up" "$FAKE_LOG"'
check "migration 未套用 src 還原" '[ "$(cat "$HOME/twitch/src/VERSION")" = old ]'
check "TM migration 中止還原 latest 標籤" 'grep -q "^tag twitch-backend:previous twitch-backend:latest" "$FAKE_LOG"'
check "TM previous 取執行中容器映像" 'grep -q "^tag sha256:oldimage twitch-backend:previous" "$FAKE_LOG"'

# VD：複製 release 失敗還原 src、不 build、寫 log
setup cpfail
export FAKE_CP_FAIL=1
run_entry
check "VD cp 失敗 exit 非 0" '[ "$rc" != 0 ]'
check "VD cp 失敗還原 src" '[ "$(cat "$HOME/twitch/src/VERSION")" = old ]'
check "VD cp 失敗不 build" '! grep -q "^compose build" "$FAKE_LOG" 2>/dev/null'
check "VD cp 失敗寫 log" 'grep -q "複製 release 失敗" "$HOME/twitch-deploy.log"'

# VD：標記 previous 失敗還原 src、不 build
setup tagfail
export FAKE_TAG_FAIL=1
run_entry
check "VD tag 失敗 exit 非 0" '[ "$rc" != 0 ]'
check "VD tag 失敗還原 src" '[ "$(cat "$HOME/twitch/src/VERSION")" = old ]'
check "VD tag 失敗不 build" '! grep -q "^compose build" "$FAKE_LOG"'
check "VD tag 失敗寫 log" 'grep -q "標記 previous 映像失敗" "$HOME/twitch-deploy.log"'

if [ "$FAILURES" -gt 0 ]; then
    echo "$FAILURES 項失敗"
    cat "$WORK/out"
    exit 1
fi
echo "全部通過"

