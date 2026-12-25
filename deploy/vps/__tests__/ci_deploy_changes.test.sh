#!/bin/sh
# 第 6 輪審查 VR（TEST-10）：ci.yml「Detect backend changes」部署決策
# shell 邏輯的測試。比照 ci_latest_guard.test.sh 直接從 ci.yml 抽出
# 該步驟的 run 段，用假 curl 回放 Actions API 的各種結論組合，確保
# 測的就是實際上線的腳本（此邏輯曾因基準選錯漏部署，見 ci.yml 註解）。
# 執行：sh deploy/vps/__tests__/ci_deploy_changes.test.sh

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
  /- name: Detect backend changes$/ { found = 1; next }
  found && !inrun && /^ *run: \|$/ { inrun = 1; match($0, /^ */); base = RLENGTH; next }
  inrun {
    if ($0 ~ /^ *$/) { print ""; next }
    match($0, /^ */)
    if (RLENGTH <= base) exit
    print substr($0, base + 3)
  }
' "$CI_YML" >"$WORK/changes.sh"

check "已從 ci.yml 抽出部署決策腳本" "grep -q 'actions/workflows/ci.yml/runs' '$WORK/changes.sh'"
check "部署決策腳本語法正確" "bash -n '$WORK/changes.sh'"
check "CI 有跑本測試" "grep -q 'ci_deploy_changes.test.sh' '$CI_YML'"

# 假 git 歷史：A（後端）→ B（只改文件）→ C（改後端）
git init -q "$WORK/repo"
(
  cd "$WORK/repo"
  mkdir -p backend
  echo v1 >backend/app.txt
  git add .
  git -c user.name=t -c user.email=t@t commit -q -m A
  echo docs >README.md
  git add .
  git -c user.name=t -c user.email=t@t commit -q -m B
  echo v2 >backend/app.txt
  git add .
  git -c user.name=t -c user.email=t@t commit -q -m C
)
SHA_A=$(git -C "$WORK/repo" rev-parse HEAD~2)
SHA_B=$(git -C "$WORK/repo" rev-parse HEAD~1)
SHA_C=$(git -C "$WORK/repo" rev-parse HEAD)
UNKNOWN_SHA=0000000000000000000000000000000000000001

# 假 curl：依 URL 回放 $FAKE_CURL_DIR 內的 runs.json / jobs-<id>.json，
# 有對應 .fail 檔就以 curl 的 HTTP 錯誤碼 22 失敗。
mkdir -p "$WORK/bin"
cat >"$WORK/bin/curl" <<'FAKE'
#!/bin/sh
for arg in "$@"; do url=$arg; done
case "$url" in
  */actions/workflows/ci.yml/runs*)
    [ -f "$FAKE_CURL_DIR/runs.fail" ] && exit 22
    cat "$FAKE_CURL_DIR/runs.json"
    ;;
  */actions/runs/*/jobs*)
    run_id=$(printf '%s' "$url" | sed -E 's#.*/actions/runs/([0-9]+)/jobs.*#\1#')
    [ -f "$FAKE_CURL_DIR/jobs-$run_id.fail" ] && exit 22
    cat "$FAKE_CURL_DIR/jobs-$run_id.json"
    ;;
  *)
    echo "假 curl 收到未預期的 URL: $url" >&2
    exit 22
    ;;
esac
FAKE
chmod +x "$WORK/bin/curl"

# 產生 jobs JSON：參數為 Deploy to VPS step 的結論清單（逗號分隔，
# 空字串 = 沒有 deploy-backend job）
jobs_json() {
  if [ -z "$1" ]; then
    printf '{"jobs":[]}'
    return
  fi
  printf '{"jobs":['
  first=1
  old_ifs=$IFS
  IFS=,
  for step_conclusion in $1; do
    [ $first -eq 1 ] || printf ','
    first=0
    printf '{"name":"deploy-backend","steps":[{"name":"Deploy to VPS","conclusion":"%s"}]}' \
      "$step_conclusion"
  done
  IFS=$old_ifs
  printf ']}'
}

# 執行抽出的腳本。參數：案例名、GITHUB_SHA、預期 deploy 值；
# 情境由呼叫端先寫好 $WORK/scenario 內的假 API 回應。
run_case() {
  : >"$WORK/out"
  rc=0
  (cd "$WORK/repo" && PATH="$WORK/bin:$PATH" FAKE_CURL_DIR="$WORK/scenario" \
    GITHUB_EVENT_NAME="${EVENT_NAME:-push}" GITHUB_SHA="$2" \
    GITHUB_REPOSITORY="owner/repo" GITHUB_RUN_ID=999 \
    GITHUB_OUTPUT="$WORK/out" GH_TOKEN=fake-token \
    bash "$WORK/changes.sh") >"$WORK/log" 2>&1 || rc=$?
  check "$1：成功結束" "[ $rc -eq 0 ]"
  check "$1：deploy=$3" "grep -qx 'deploy=$3' '$WORK/out'"
  EVENT_NAME=push
}

new_scenario() {
  rm -rf "$WORK/scenario"
  mkdir -p "$WORK/scenario"
}

# runs 清單 JSON：參數為 "id:sha" 清單（空白分隔，新到舊）
runs_json() {
  printf '{"workflow_runs":['
  first=1
  for entry in $1; do
    [ $first -eq 1 ] || printf ','
    first=0
    printf '{"id":%s,"head_sha":"%s"}' "${entry%%:*}" "${entry#*:}"
  done
  printf ']}'
}

# 1. 手動觸發：不查 API 直接部署（假 curl 全失敗也不影響）
new_scenario
touch "$WORK/scenario/runs.fail"
EVENT_NAME=workflow_dispatch run_case "手動觸發" "$SHA_B" true

# 2. runs API 失敗：找不到基準，直接部署
new_scenario
touch "$WORK/scenario/runs.fail"
run_case "runs API 失敗" "$SHA_B" true

# 3. 上次部署成功（A）後只改文件（B）：略過部署
new_scenario
runs_json "100:$SHA_A" >"$WORK/scenario/runs.json"
jobs_json "success" >"$WORK/scenario/jobs-100.json"
run_case "上次成功後只改文件" "$SHA_B" false

# 4. 上次部署成功（A）後改後端（C）：部署
new_scenario
runs_json "100:$SHA_A" >"$WORK/scenario/runs.json"
jobs_json "success" >"$WORK/scenario/jobs-100.json"
run_case "上次成功後改後端" "$SHA_C" true

# 5. 較新的 run 全部 skipped，往前找到成功基準（A），其後只改文件：略過
new_scenario
runs_json "101:$SHA_B 100:$SHA_A" >"$WORK/scenario/runs.json"
jobs_json "skipped,skipped" >"$WORK/scenario/jobs-101.json"
jobs_json "success" >"$WORK/scenario/jobs-100.json"
run_case "skipped 後找到成功基準" "$SHA_B" false

# 6. 沒有 deploy-backend job（空結論）同樣往前找基準
new_scenario
runs_json "101:$SHA_B 100:$SHA_A" >"$WORK/scenario/runs.json"
jobs_json "" >"$WORK/scenario/jobs-101.json"
jobs_json "success" >"$WORK/scenario/jobs-100.json"
run_case "空結論後找到成功基準" "$SHA_B" false

# 7. 本 run 自己出現在清單最前面：跳過自己，用上一個成功基準
new_scenario
runs_json "999:$SHA_B 100:$SHA_A" >"$WORK/scenario/runs.json"
jobs_json "success" >"$WORK/scenario/jobs-100.json"
run_case "跳過本 run" "$SHA_B" false

# 8. 混合結論 skipped,failure：狀態不明，直接部署
new_scenario
runs_json "101:$SHA_B 100:$SHA_A" >"$WORK/scenario/runs.json"
jobs_json "skipped,failure" >"$WORK/scenario/jobs-101.json"
jobs_json "success" >"$WORK/scenario/jobs-100.json"
run_case "混合結論 skipped,failure" "$SHA_B" true

# 9. failure / cancelled / 進行中（null 會被 jq 轉 unknown）：直接部署
for conclusion in failure cancelled unknown; do
  new_scenario
  runs_json "101:$SHA_B 100:$SHA_A" >"$WORK/scenario/runs.json"
  jobs_json "$conclusion" >"$WORK/scenario/jobs-101.json"
  jobs_json "success" >"$WORK/scenario/jobs-100.json"
  run_case "結論 $conclusion" "$SHA_B" true
done

# 10. 同一 run 多次 attempt 有一次 success：視為已部署，作為基準
new_scenario
runs_json "100:$SHA_A" >"$WORK/scenario/runs.json"
jobs_json "failure,success" >"$WORK/scenario/jobs-100.json"
run_case "多次 attempt 有 success" "$SHA_B" false

# 11. jobs API 失敗：不往前找舊基準，直接部署
new_scenario
runs_json "101:$SHA_B 100:$SHA_A" >"$WORK/scenario/runs.json"
touch "$WORK/scenario/jobs-101.fail"
jobs_json "success" >"$WORK/scenario/jobs-100.json"
run_case "jobs API 失敗" "$SHA_B" true

# 12. 成功基準的 sha 不在本 repo（歷史改寫）：直接部署
new_scenario
runs_json "100:$UNKNOWN_SHA" >"$WORK/scenario/runs.json"
jobs_json "success" >"$WORK/scenario/jobs-100.json"
run_case "基準 sha 不存在" "$SHA_B" true

# 13. 全部 run 都 skipped、找不到基準：部署
new_scenario
runs_json "101:$SHA_B 100:$SHA_A" >"$WORK/scenario/runs.json"
jobs_json "skipped" >"$WORK/scenario/jobs-101.json"
jobs_json "skipped" >"$WORK/scenario/jobs-100.json"
run_case "找不到成功基準" "$SHA_B" true

if [ "$FAILURES" -gt 0 ]; then
  echo "$FAILURES 項失敗"
  exit 1
fi
echo "全部通過"
