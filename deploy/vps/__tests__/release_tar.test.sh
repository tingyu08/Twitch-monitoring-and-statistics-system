#!/bin/sh
# 第 6 輪審查 WY：release_tar.sh 的 shell 測試。
# 執行：sh deploy/vps/__tests__/release_tar.test.sh
#
# 真 repo 斷言必要檔案、REVISION、無 deploy/ 與 symlink；backend/exports
# 在真 repo 未被追蹤（斷言「不含」是空測），改在暫存 fixture repo 提交
# backend/exports 與 frontend/src 後跑複製過去的腳本驗排除。
# 另驗 tar 清單路徑與 ci.yml「Detect backend changes」diff 清單同步：
# tar 內有、diff 清單沒有的路徑，改了永遠不會觸發部署。

set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
CI_YML="$ROOT/.github/workflows/ci.yml"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

FAILURES=0
pass() { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILURES=$((FAILURES + 1)); }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }

# --- 真 repo ---
sh "$ROOT/deploy/vps/release_tar.sh" >"$WORK/release.tar"
tar -tf "$WORK/release.tar" >"$WORK/list.txt"

for f in Dockerfile .dockerignore backend/package.json package.json \
  package-lock.json frontend/package.json extension/package.json REVISION; do
  check "tar 含 $f" "grep -qx '$f' '$WORK/list.txt'"
done
check "tar 不含 deploy/" "! grep -q '^deploy/' '$WORK/list.txt'"
check "tar 不含 frontend/src" "! grep -q '^frontend/src/' '$WORK/list.txt'"

mkdir "$WORK/extract"
tar -xf "$WORK/release.tar" -C "$WORK/extract"
check "REVISION 等於 HEAD" \
  "[ \"\$(cat '$WORK/extract/REVISION')\" = \"\$(git -C '$ROOT' rev-parse HEAD)\" ]"
check "tar 內無 symlink（VPS 入口會拒收）" \
  "[ -z \"\$(find '$WORK/extract' -type l -print -quit)\" ]"

# --- fixture repo：排除規則 ---
FIX="$WORK/fixture"
mkdir -p "$FIX/deploy/vps" "$FIX/backend/exports" "$FIX/frontend/src" "$FIX/extension"
cp "$ROOT/deploy/vps/release_tar.sh" "$FIX/deploy/vps/"
cd "$FIX"
git init -q
git config user.email ci@example.invalid
git config user.name ci
for f in Dockerfile .dockerignore package.json package-lock.json \
  backend/package.json backend/exports/viewers.zip \
  frontend/package.json frontend/src/page.tsx extension/package.json; do
  echo x >"$f"
done
git add -A
git commit -qm fixture
sh deploy/vps/release_tar.sh >"$WORK/fixture.tar"
tar -tf "$WORK/fixture.tar" >"$WORK/fixture-list.txt"
check "fixture：排除 backend/exports" \
  "! grep -q '^backend/exports/' '$WORK/fixture-list.txt'"
check "fixture：不含 frontend/src" \
  "! grep -q '^frontend/src/' '$WORK/fixture-list.txt'"
check "fixture：含 backend/package.json" \
  "grep -qx 'backend/package.json' '$WORK/fixture-list.txt'"

# --- 與 Detect backend changes diff 清單同步 ---
# diff 清單那行形如：git diff --quiet "$base" "$GITHUB_SHA" -- backend Dockerfile ...
DIFF_PATHS=$(grep 'git diff --quiet' "$CI_YML" | sed 's/.*-- //; s/; then//')
for p in Dockerfile .dockerignore backend package.json package-lock.json \
  frontend/package.json extension/package.json; do
  check "diff 清單含 $p" "echo ' $DIFF_PATHS ' | grep -q ' $p '"
done

if [ "$FAILURES" -gt 0 ]; then
  echo "$FAILURES failure(s)"
  exit 1
fi
echo "all release_tar tests passed"
