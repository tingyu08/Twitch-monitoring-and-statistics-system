#!/bin/sh
# PostgreSQL 每日備份：pg_dump -Fc → 驗證（目錄檢查 + 整檔讀取）
# → 才算完成。安裝與啟用見同目錄 README.md「DB 備份與還原」與
# backup.cron.example；本檔不在 release tar 內，須人工裝到
# ~/bin/twitch-backup，不要讓 cron 指向部署目錄內的副本。
#
# 環境變數（皆可選）：
#   BACKUP_DIR         備份根目錄，預設 ~/backups；自動備份放
#                      其下 auto/ 子目錄，修剪只動該子目錄，
#                      手動備份（migration 前等）放根目錄
#                      不會被修剪刪掉。
#   BACKUP_KEEP        保留份數，預設 14（正整數）。
#   TWITCH_DIR         compose 目錄，預設 ~/twitch；DB 名取自
#                      其 .env 的 DATABASE_URL（真還原切換
#                      DATABASE_URL 後，備份自動跟著新 DB，
#                      不會天天成功備到舊 DB）。
#   BACKUP_DB_SERVICE  compose 的 DB 服務名，預設 db；
#                      DATABASE_URL 的 host 必須等於它，否則
#                      中止（DB 不在 compose 內時本腳本不適用，
#                      不要硬改——密碼經參數列傳遞會外洩）。
#   BACKUP_OFFSITE_CMD 異地複本程式的絕對路徑（可執行檔），
#                      以備份檔路徑為唯一參數呼叫；不接受
#                      shell 字串。未設時印警告，備份仍算完成
#                      ——但僅本機擋不了整台 VPS 損壞。
#                      離機前須加密（內容含個資與 token 密文）。
#
# 失敗行為：任一步失敗 exit 非 0、刪 .partial 半成品、不修剪
# 舊備份。flock 防重入：已有備份在跑時 exit 0 跳過。

set -eu
umask 077

BACKUP_DIR=${BACKUP_DIR:-"$HOME/backups"}
BACKUP_KEEP=${BACKUP_KEEP:-14}
TWITCH_DIR=${TWITCH_DIR:-"$HOME/twitch"}
DB_SERVICE=${BACKUP_DB_SERVICE:-db}
AUTO_DIR="$BACKUP_DIR/auto"

case "$BACKUP_KEEP" in
  '' | *[!0-9]*)
    echo "BACKUP_KEEP 必須是正整數，收到：$BACKUP_KEEP" >&2
    exit 1
    ;;
esac
[ "$BACKUP_KEEP" -ge 1 ] || {
  echo "BACKUP_KEEP 至少 1，收到：$BACKUP_KEEP" >&2
  exit 1
}
if [ -n "${BACKUP_OFFSITE_CMD:-}" ]; then
  case "$BACKUP_OFFSITE_CMD" in
    /*) ;;
    *)
      echo "BACKUP_OFFSITE_CMD 必須是絕對路徑：$BACKUP_OFFSITE_CMD" >&2
      exit 1
      ;;
  esac
  [ -x "$BACKUP_OFFSITE_CMD" ] || {
    echo "BACKUP_OFFSITE_CMD 不可執行：$BACKUP_OFFSITE_CMD" >&2
    exit 1
  }
fi

mkdir -p "$AUTO_DIR"
chmod 700 "$BACKUP_DIR" "$AUTO_DIR"

# 防重入：鎖檔放備份根目錄；flock 不存在時退回無鎖（仍可跑，
# 但 cron 間隔須大於備份耗時）。
if command -v flock >/dev/null 2>&1; then
  exec 9>"$BACKUP_DIR/.backup.lock"
  if ! flock -n 9; then
    echo "已有備份進行中，本次跳過"
    exit 0
  fi
fi
# 清上次被中斷留下的半成品（已持鎖，不會誤刪進行中的備份）
rm -f "$AUTO_DIR"/auto_*.dump.partial

# DB 名與 host 取自 .env 的 DATABASE_URL，只取這兩段、不印出
# 整串（內含密碼）。不 source .env（不是 shell 語法）。
# .env 可能是 CRLF（Windows 編輯過）：必須先刪 CR 再去引號，
# 否則 CR 會留在 DB 名尾端；有引號時 CR 在收尾引號之後，
# 連引號都去不掉。
ENV_FILE="$TWITCH_DIR/.env"
[ -f "$ENV_FILE" ] || {
  echo "找不到 $ENV_FILE" >&2
  exit 1
}
DB_URL=$(sed -n 's/^DATABASE_URL=//p' "$ENV_FILE" | tail -n 1 |
  tr -d '\r' | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")
[ -n "$DB_URL" ] || {
  echo "$ENV_FILE 缺 DATABASE_URL" >&2
  exit 1
}
# postgresql://user:pass@host:port/dbname?query → host、dbname
URL_REST=${DB_URL#*://}
URL_HOSTPORT=${URL_REST#*@}
URL_HOST=${URL_HOSTPORT%%[:/]*}
URL_PATH=${URL_HOSTPORT#*/}
PG_DB=${URL_PATH%%[?]*}
unset DB_URL URL_REST URL_HOSTPORT URL_PATH
[ -n "$PG_DB" ] || {
  echo "DATABASE_URL 解析不到 DB 名，中止" >&2
  exit 1
}
[ "$URL_HOST" = "$DB_SERVICE" ] || {
  echo "DATABASE_URL 的 host（$URL_HOST）不是 compose 服務名" >&2
  echo "（$DB_SERVICE），DB 不在本腳本假設的位置，中止備份" >&2
  exit 1
}

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
FINAL="$AUTO_DIR/auto_$STAMP.dump"
PARTIAL="$FINAL.partial"
[ ! -e "$FINAL" ] || {
  echo "備份檔已存在（同秒重跑？）：$FINAL" >&2
  exit 1
}
trap 'rm -f "$PARTIAL"' EXIT HUP INT TERM

cd "$TWITCH_DIR"
# 使用者取容器內的 POSTGRES_USER（官方映像本機 socket 免密碼），
# 主機端不讀 db.env。--lock-wait-timeout 避免 migration 持鎖時
# 無限排隊、還擋住後續查詢。
docker compose exec -T "$DB_SERVICE" sh -c \
  'exec pg_dump -Fc --lock-wait-timeout=60s -U "${POSTGRES_USER:-postgres}" -d "$1"' \
  sh "$PG_DB" </dev/null >"$PARTIAL"
[ -s "$PARTIAL" ] || {
  echo "備份檔為空，視為失敗" >&2
  exit 1
}
# 驗證一：目錄含關鍵表的資料項（擋備到空 DB／錯 DB）。
# pg_restore -l 只讀檔頭目錄，資料段截斷仍會通過，所以還要
# 驗證二：整檔讀取轉成 SQL 丟棄，截斷或損壞在此失敗。
LISTING=$(docker compose exec -T "$DB_SERVICE" pg_restore -l <"$PARTIAL")
for table in viewers _prisma_migrations; do
  case "$LISTING" in
    *"TABLE DATA public $table "* | *"TABLE DATA public $table") ;;
    *)
      echo "備份目錄缺 $table 的資料項，視為失敗（備到空 DB？）" >&2
      exit 1
      ;;
  esac
done
docker compose exec -T "$DB_SERVICE" pg_restore -f /dev/null <"$PARTIAL"

mv "$PARTIAL" "$FINAL"
trap - EXIT HUP INT TERM
echo "備份完成：$FINAL（$(wc -c <"$FINAL" | tr -d ' ') bytes）"

# 異地複本：失敗讓 cron 看見（exit 非 0），本機備份保留。
# 9>&- 關鎖 fd，子程序不占鎖。
if [ -n "${BACKUP_OFFSITE_CMD:-}" ]; then
  if ! "$BACKUP_OFFSITE_CMD" "$FINAL" 9>&-; then
    echo "異地複本失敗（本機備份已完成）：$FINAL" >&2
    exit 1
  fi
  echo "異地複本完成"
else
  echo "警告：未設 BACKUP_OFFSITE_CMD，備份僅在本機，擋不了整台 VPS 損壞" >&2
fi

# 修剪：只認 auto/ 內本腳本命名，glob 字典序即時間序（UTC
# 時間戳），保留最近 BACKUP_KEEP 份、逐一刪最舊。不解析 ls。
set -- "$AUTO_DIR"/auto_*.dump
[ -e "$1" ] || set --
while [ "$#" -gt "$BACKUP_KEEP" ]; do
  echo "修剪舊備份：$1"
  rm -f "$1"
  shift
done
