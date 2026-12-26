#!/bin/sh
# 從 git 歷史清除 backend/exports/ 下的資料匯出檔。
#
# 用法：
#   scripts/purge-export-zips-from-history.sh <repo-url> <work-dir>
#   scripts/purge-export-zips-from-history.sh <repo-url> <work-dir> --execute
#
# 預設 dry-run：自行 clone 到 work-dir（必須不存在或為空目錄）、
# 列舉歷史中的匯出路徑並檢查，不改寫任何歷史。--execute 才在該
# clone 內改寫歷史；改寫後逐項驗證，全過才印出 force-push 指令。
# 本腳本永遠不 push，push 由操作者看過驗證結果後自行執行。
# 完整程序與前後檢查清單見 docs/guides/export-zip-history-purge.md。
#
# 注意：work-dir 的 clone 在改寫前含有要清除的檔案，dry-run 後
# 若不接著執行改寫，請刪除整個 work-dir，不要留著。
set -eu

EXPECTED_PATH_COUNT=2
EXPORT_PREFIX="backend/exports/"

die() {
  echo "錯誤：$1" >&2
  exit 1
}

# 印出時遮罩 URL 內的憑證，避免 token 進終端機紀錄。
mask_url() {
  printf '%s' "$1" | sed 's#://[^@/]*@#://***@#'
}

[ $# -ge 2 ] && [ $# -le 3 ] || die "用法：$0 <repo-url> <work-dir> [--execute]"
REPO_URL=$1
WORK_DIR=$2
MODE=dry-run
if [ $# -eq 3 ]; then
  [ "$3" = "--execute" ] || die "未知參數：$3（只接受 --execute）"
  MODE=execute
fi

command -v git >/dev/null 2>&1 || die "找不到 git"
command -v git-filter-repo >/dev/null 2>&1 ||
  die "找不到 git-filter-repo，請先安裝（pip install git-filter-repo）"
git-filter-repo --help 2>/dev/null | grep -q -- "--sensitive-data-removal" ||
  die "git-filter-repo 版本太舊，不支援 --sensitive-data-removal，請升級"

if [ -e "$WORK_DIR" ] && [ -n "$(ls -A "$WORK_DIR" 2>/dev/null)" ]; then
  die "work-dir 已存在且非空：$WORK_DIR（每次執行請用新的空目錄）"
fi

echo "repo：$(mask_url "$REPO_URL")"
echo "模式：$MODE"

# 改寫前的遠端狀態：之後驗證遠端未被動過、組 force-with-lease 用。
OLD_REFS=$(git ls-remote --refs "$REPO_URL" 'refs/heads/*' 'refs/tags/*') ||
  die "git ls-remote 失敗，無法確認遠端狀態"
[ -n "$OLD_REFS" ] || die "遠端沒有任何分支或 tag"
MAIN_OLD=$(printf '%s\n' "$OLD_REFS" | awk '$2 == "refs/heads/main" {print $1}')
[ -n "$MAIN_OLD" ] || die "遠端找不到 refs/heads/main"
MAIN_SHORT=$(printf '%s' "$MAIN_OLD" | cut -c1-8)
echo "遠端 main：$MAIN_OLD"

git clone --quiet "$REPO_URL" "$WORK_DIR"
cd "$WORK_DIR"

# 列舉歷史中出現過的匯出路徑。數量與預期不符就停：多出來的路徑
# 可能是另一份匯出檔，必須先人工確認，不能順手一起刪或漏刪。
PATHS=$(git log --all --pretty=format: --name-only -- "$EXPORT_PREFIX" |
  sort -u | grep -v '^$' || true)
PATH_COUNT=$(printf '%s\n' "$PATHS" | grep -c . || true)
echo "歷史中的匯出路徑（$PATH_COUNT 個，預期 $EXPECTED_PATH_COUNT 個）："
printf '%s\n' "$PATHS" | sed 's/^/  /'
[ "$PATH_COUNT" -eq "$EXPECTED_PATH_COUNT" ] ||
  die "匯出路徑數量與預期不符，停止。先人工確認多出或缺少的路徑是什麼。"
case "$PATHS" in
  *" "*) die "匯出路徑含空白，本腳本的參數組裝不支援，停止" ;;
esac

# 收集這些路徑的 blob，並確認同一 blob 沒有出現在其他路徑；
# 有的話只刪這兩個路徑清不乾淨，必須先擴大評估。
# 逐路徑收集 blob：rev-list --objects 對同一 blob 只列一次且
# 路徑取先遇到的那個，不逐路徑查會漏掉也出現在別處的 blob。
BLOBS=""
for p in $PATHS; do
  BLOBS="$BLOBS
$(git rev-list --all --objects -- "$p" | awk -v path="$p" '$2 == path {print $1}')"
done
BLOBS=$(printf '%s\n' "$BLOBS" | sort -u | grep -v '^$' || true)
[ -n "$BLOBS" ] || die "找不到匯出路徑對應的 blob，狀態異常，停止"
for blob in $BLOBS; do
  blob_paths=$(git log --all --find-object="$blob" --pretty=format: --name-only |
    sort -u | grep -v '^$' || true)
  for p in $blob_paths; do
    printf '%s\n' "$PATHS" | grep -qxF "$p" ||
      die "同一 blob 也出現在其他路徑：$p，停止。先人工確認。"
  done
done
echo "blob 檢查通過：所有匯出 blob 只出現在上述路徑。"

# 改寫前基準：main 的 tree 與各分支 commit 數。匯出檔早已從
# main 移除，所以改寫前後 main 的 tree 必須完全相同，這是
# 「沒有誤刪其他檔案」最強的證據。
MAIN_TREE_OLD=$(git rev-parse "$MAIN_OLD^{tree}")
COUNTS_FILE=$(mktemp)
trap 'rm -f "$COUNTS_FILE"' EXIT
printf '%s\n' "$OLD_REFS" | while read -r sha ref; do
  case "$ref" in
    refs/heads/*) echo "$ref $(git rev-list --count "$sha")" ;;
  esac
done > "$COUNTS_FILE"
OLD_COUNTS=$(cat "$COUNTS_FILE")

if [ "$MODE" = "dry-run" ]; then
  echo ""
  echo "dry-run 完成，沒有改寫任何歷史。"
  echo "確認要改寫時，用新的空目錄重跑並加 --execute；"
  echo "本目錄的 clone 含要清除的檔案，不用就整目錄刪除。"
  exit 0
fi

# 改寫前最後確認：確認字串綁定當下遠端 main，確保操作者看的是
# 最新狀態；stdin 不是終端機就拒絕，避免被排程或管線誤觸。
[ -t 0 ] || die "--execute 需要在終端機互動執行"
printf '輸入 PURGE-%s 確認改寫歷史（不會 push）：' "$MAIN_SHORT"
read -r CONFIRM
[ "$CONFIRM" = "PURGE-$MAIN_SHORT" ] || die "確認字串不符，停止，未改寫"

FILTER_ARGS=""
for p in $PATHS; do
  FILTER_ARGS="$FILTER_ARGS --path $p"
done
# --prune-empty never：移除匯出檔的 commit 可能變空，保留它，
# 本專案靠 commit message 查追蹤編號，不能讓 commit 消失。
# shellcheck disable=SC2086
git filter-repo --sensitive-data-removal --invert-paths $FILTER_ARGS \
  --prune-empty never

echo ""
echo "改寫完成，逐項驗證："

# 驗證一：匯出路徑在所有 refs 的歷史中消失。
REMAINING=$(git log --all --pretty=format: --name-only -- "$EXPORT_PREFIX" |
  sort -u | grep -v '^$' || true)
[ -z "$REMAINING" ] || die "驗證失敗：歷史中仍有匯出路徑：$REMAINING"
echo "  路徑已從所有歷史消失"

# 驗證二：舊 blob 物件不存在。
for blob in $BLOBS; do
  if git cat-file -e "$blob" 2>/dev/null; then
    die "驗證失敗：舊 blob 仍存在"
  fi
done
echo "  舊 blob 物件不存在"

# 驗證三：main 改寫前後 tree 相同、各分支 commit 數相同。
MAIN_NEW=$(git rev-parse refs/heads/main)
MAIN_TREE_NEW=$(git rev-parse "$MAIN_NEW^{tree}")
[ "$MAIN_TREE_NEW" = "$MAIN_TREE_OLD" ] ||
  die "驗證失敗：main 的 tree 改變了（改寫前 $MAIN_TREE_OLD，改寫後 $MAIN_TREE_NEW）"
echo "  main 的 tree 改寫前後相同"
printf '%s\n' "$OLD_COUNTS" | while read -r ref count; do
  new_count=$(git rev-list --count "$ref")
  [ "$new_count" -eq "$count" ] ||
    die "驗證失敗：$ref 的 commit 數改變（$count -> $new_count）"
done
echo "  各分支 commit 數相同"

# 驗證四：repo 完整性與遠端未被動過。
git fsck --full >/dev/null 2>&1 || die "驗證失敗：git fsck 未通過"
echo "  git fsck 通過"
NEW_REMOTE_REFS=$(git ls-remote --refs "$REPO_URL" 'refs/heads/*' 'refs/tags/*')
[ "$NEW_REMOTE_REFS" = "$OLD_REFS" ] ||
  die "驗證失敗：遠端在改寫期間被動過，停止。重新評估後再決定 push。"
echo "  遠端未被動過"

echo ""
echo "全部驗證通過。以下是 force-push 指令（本腳本不執行）："
echo "push 前先確認 branch protection / rulesets 已暫時放行 force-push，"
echo "並完成 docs/guides/export-zip-history-purge.md 的執行前清單。"
MASKED_URL=$(mask_url "$REPO_URL")
printf '%s\n' "$OLD_REFS" | while read -r old_sha ref; do
  new_sha=$(git rev-parse "$ref" 2>/dev/null || echo "")
  if [ -z "$new_sha" ]; then
    echo "# $ref 在改寫後不存在，請人工確認後再決定是否刪除遠端"
  elif [ "$new_sha" = "$old_sha" ]; then
    echo "# $ref 未受影響，不需 push"
  else
    echo "git push $MASKED_URL $new_sha:$ref --force-with-lease=$ref:$old_sha"
  fi
done
echo ""
echo "commit 對照表：$WORK_DIR/.git/filter-repo/commit-map"
echo "push 並完成事後驗證後，刪除本目錄與所有含舊歷史的備份。"
