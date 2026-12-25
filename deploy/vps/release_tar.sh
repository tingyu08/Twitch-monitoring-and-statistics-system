#!/bin/sh
# 第 6 輪審查 WY：release tar 清單的唯一來源，tar 輸出到 stdout。
#
# ci.yml 的 Deploy to VPS step 與 docker-build job 共用這支：前者把 tar
# 送上 VPS，後者解開同一份 tar 做 docker build。若兩邊各寫一份清單，
# Dockerfile 日後 COPY 清單外的檔案時 CI build 會過、VPS 會壞（假綠）。
#
# 清單變更時同步檢查 ci.yml「Detect backend changes」的 diff 路徑：
# tar 內的路徑若不在 diff 清單，改了它永遠不會觸發部署
# （release_tar.test.sh 有同步檢查）。
# backend/exports 是觀眾個資匯出檔，不送上去。
# deploy/vps/ 不送：入口腳本需人工安裝，tar 內的腳本不會被執行（CA）。

set -eu

cd "$(dirname "$0")/../.."

# REVISION 由腳本自己產生（內容 = HEAD），不污染工作區；
# git archive --add-file 只取 basename，暫存目錄路徑不影響 tar 內路徑。
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
git rev-parse HEAD >"$TMP/REVISION"

git archive --format=tar --add-file="$TMP/REVISION" HEAD \
  Dockerfile .dockerignore backend \
  package.json package-lock.json frontend/package.json extension/package.json \
  ':(exclude)backend/exports'
