#!/bin/sh
# 第 6 輪審查 CE：ci.yml「Ensure commit is latest main」守衛的 shell 測試。
# 直接從 ci.yml 抽出該步驟的 run 段，對本機假遠端執行，確保測的就是實際上線的腳本。
# 執行：sh deploy/vps/__tests__/ci_latest_guard.test.sh

set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
CI_YML="$HERE/../../../.github/workflows/ci.yml"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

FAILURES=0
pass() { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILURES=$((FAILURES + 1)); }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }

# 取出 step 名稱之後第一個 `run: |` 區塊，去掉共同縮排
awk '
  /- name: Ensure commit is latest main$/ { found = 1; next }
  found && !inrun && /^ *run: \|$/ { inrun = 1; match($0, /^ */); base = RLENGTH; next }
  inrun {
    if ($0 ~ /^ *$/) { print ""; next }
    match($0, /^ */)
    if (RLENGTH <= base) exit
    print substr($0, base + 3)
  }
' "$CI_YML" >"$WORK/guard.sh"

check "已從 ci.yml 抽出守衛腳本" "grep -q 'ls-remote' '$WORK/guard.sh'"
check "守衛腳本語法正確" "bash -n '$WORK/guard.sh'"
# 第 6 輪審查 LG：queue: max 防止 pending 的最新提交被後排入的舊提交取消
check "deploy concurrency 使用 queue: max" "grep -q '^      queue: max\$' '$CI_YML'"

# 假遠端：bare repo 上有 old、new 兩個 main 提交
git init -q --bare "$WORK/origin.git"
git -C "$WORK/origin.git" symbolic-ref HEAD refs/heads/main
git init -q "$WORK/src"
(
  cd "$WORK/src"
  git -c user.name=t -c user.email=t@t commit -q --allow-empty -m old
  git -c user.name=t -c user.email=t@t commit -q --allow-empty -m new
  git push -q "$WORK/origin.git" HEAD:refs/heads/main
)
OLD=$(git -C "$WORK/src" rev-parse HEAD~1)
NEW=$(git -C "$WORK/src" rev-parse HEAD)
git clone -q "$WORK/origin.git" "$WORK/checkout"

run_guard() {
  : >"$WORK/out"
  : >"$WORK/summary"
  (cd "$1" && GITHUB_SHA="$2" GITHUB_OUTPUT="$WORK/out" GITHUB_STEP_SUMMARY="$WORK/summary" \
    bash "$WORK/guard.sh") >"$WORK/log" 2>&1
}

run_guard "$WORK/checkout" "$NEW" && rc=0 || rc=$?
check "main 最新提交：成功結束" "[ $rc -eq 0 ]"
check "main 最新提交：latest=true" "grep -qx 'latest=true' '$WORK/out'"
check "main 最新提交：不輸出 warning、不寫 summary" "! grep -q '::warning' '$WORK/log' && [ ! -s '$WORK/summary' ]"

run_guard "$WORK/checkout" "$OLD" && rc=0 || rc=$?
check "舊提交（重跑舊 run）：成功結束" "[ $rc -eq 0 ]"
check "舊提交：latest=false" "grep -qx 'latest=false' '$WORK/out'"
# 第 6 輪審查 CF：略過時要用 warning 明確標示未部署（notice 容易被忽略，較新提交 CI 失敗時
# 本提交也不會上線），並寫入 run 摘要
check "舊提交：輸出 warning（非 notice）" "grep -q '::warning' '$WORK/log' && ! grep -q '::notice' '$WORK/log'"
check "舊提交：warning 標示未部署並指向人工處理" "grep '::warning' '$WORK/log' | grep -q '未部署' && grep '::warning' '$WORK/log' | grep -q 'deploy/vps/README.md'"
check "舊提交：寫入 step summary" "grep -q '未部署' '$WORK/summary'"

# 遠端 main 在 checkout 之後前進（較新的 push 已進來）：本地 refs 過期也要以遠端為準
(
  cd "$WORK/src"
  git -c user.name=t -c user.email=t@t commit -q --allow-empty -m newer
  git push -q "$WORK/origin.git" HEAD:refs/heads/main
)
run_guard "$WORK/checkout" "$NEW" && rc=0 || rc=$?
check "遠端已前進：latest=false" "[ $rc -eq 0 ] && grep -qx 'latest=false' '$WORK/out'"

# 查不到遠端：中止（非零），不輸出 latest
git -C "$WORK/checkout" remote set-url origin "$WORK/missing.git"
run_guard "$WORK/checkout" "$NEW" && rc=0 || rc=$?
check "遠端無法查詢：失敗結束" "[ $rc -ne 0 ]"
check "遠端無法查詢：不輸出 latest" "! grep -q latest '$WORK/out'"
check "遠端無法查詢：輸出 error" "grep -q '::error' '$WORK/log'"

if [ "$FAILURES" -gt 0 ]; then
  echo "$FAILURES 項失敗"
  exit 1
fi
echo "全部通過"
