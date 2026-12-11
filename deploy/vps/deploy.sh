#!/bin/sh
# 手動重新部署用的薄包裝（第 6 輪審查 CA）。
#
# 部署邏輯（建置、健康檢查、觀察期、回滾）只存在 deploy_entry.sh 一份；這支不含任何
# 部署邏輯，只把一個 release 目錄打成 tar 餵給「VPS 上已安裝的」入口腳本
# ~/bin/twitch-deploy-entry，避免兩份邏輯漂移。入口腳本不會執行這支，也不會執行
# tar 內任何腳本。
#
# 用法（在 VPS 上）：
#   sh deploy/vps/deploy.sh [RELEASE_DIR]   # 預設 ~/twitch-release（上一次部署收到的內容）
# 等同於：
#   tar -C ~/twitch-release -cf - . | sh ~/bin/twitch-deploy-entry

set -eu

ENTRY="$HOME/bin/twitch-deploy-entry"
SRC_DIR=${1:-"$HOME/twitch-release"}

[ -f "$ENTRY" ] || { echo "找不到 $ENTRY，請先依 deploy/vps/README.md 安裝入口腳本"; exit 1; }
[ -d "$SRC_DIR" ] || { echo "找不到 release 目錄 $SRC_DIR"; exit 1; }

# 先打包到暫存檔再餵給入口：入口會刪除並重建 ~/twitch-release，不能邊讀邊刪
TARBALL=$(mktemp)
trap 'rm -f "$TARBALL"' EXIT
tar -C "$SRC_DIR" -cf "$TARBALL" .
sh "$ENTRY" <"$TARBALL"
