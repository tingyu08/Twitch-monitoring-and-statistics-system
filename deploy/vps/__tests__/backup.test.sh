#!/bin/sh
# backup.sh 的 shell 測試（stub docker，不碰真 DB）。
# 執行：sh deploy/vps/__tests__/backup.test.sh
# 驗：成功路徑與修剪只動 auto/、dump 失敗不留半成品且不修剪、
# 目錄缺關鍵表與整檔讀取失敗都判失敗、DATABASE_URL host 不符
# 中止、CRLF 的 .env 能備份且 DB 名乾淨、異地掛勾絕對路徑與
# 失敗傳播、照抄 crontab 範例能備份成功、env 範本預設帶四個
# 停用變數、BACKUP_KEEP 驗證。

set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
SCRIPT="$HERE/../backup.sh"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

FAILURES=0
pass() { echo "ok   - $1"; }
fail() { echo "FAIL - $1"; FAILURES=$((FAILURES + 1)); }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }

# --- fixture：假 twitch 目錄 + stub docker ---
mkdir -p "$WORK/twitch" "$WORK/bin" "$WORK/backups/auto"
printf 'DATABASE_URL=postgresql://app:secret@db:5432/twitchdb?schema=public\n' \
  >"$WORK/twitch/.env"

cat >"$WORK/bin/docker" <<'STUB'
#!/bin/sh
# stub：compose exec -T db <cmd...>
# pg_dump 印假 archive；pg_restore -l 印目錄；pg_restore -f
# 讀 stdin，內容含 CORRUPT 時失敗（模擬截斷）。
# STUB_DUMP_FAIL=1 時 pg_dump 失敗；STUB_LISTING=empty 時
# 目錄缺關鍵表。pg_dump 的 DB 名（最後一個參數）原樣寫進
# STUB_DB_LOG；不是 twitchdb 就失敗，比照真 DB 找不到該名稱，
# 否則 DB 名解析錯了測試仍會通過。
shift 3 # compose exec -T
shift    # 服務名
case "$*" in
  *pg_dump*)
    for db; do :; done
    printf '%s' "$db" >"$STUB_DB_LOG"
    [ "$db" = twitchdb ] || {
      echo "stub：DB 不存在" >&2
      exit 1
    }
    [ -n "${STUB_DUMP_FAIL:-}" ] && exit 1
    if [ -n "${STUB_CORRUPT:-}" ]; then
      echo "FAKE-ARCHIVE CORRUPT"
    else
      echo "FAKE-ARCHIVE"
    fi
    ;;
  *"pg_restore -l"*)
    cat >/dev/null
    if [ "${STUB_LISTING:-}" = "empty" ]; then
      echo "1; 0 0 TABLE public something postgres"
    else
      echo "10; 0 100 TABLE DATA public viewers postgres"
      echo "11; 0 101 TABLE DATA public _prisma_migrations postgres"
    fi
    ;;
  *"pg_restore -f"*)
    if grep -q CORRUPT; then exit 1; fi
    ;;
  *)
    echo "stub 未預期的指令：$*" >&2
    exit 1
    ;;
esac
STUB
chmod +x "$WORK/bin/docker"

run_backup() {
  env PATH="$WORK/bin:$PATH" BACKUP_DIR="$WORK/backups" \
    TWITCH_DIR="$WORK/twitch" STUB_DB_LOG="$WORK/pg_dump.db" \
    "$@" sh "$SCRIPT"
}

# 既有：3 份舊自動備份 + 1 份手動備份（根目錄，不可被修剪）
for stamp in 20260101T000000Z 20260102T000000Z 20260103T000000Z; do
  echo old >"$WORK/backups/auto/auto_$stamp.dump"
done
echo manual >"$WORK/backups/twitch_20260101T000000Z.dump"

# --- 成功 + 修剪（KEEP=2：新備份 + 最新舊份）---
OUT=$(run_backup BACKUP_KEEP=2 2>&1)
check "成功印出備份完成" "printf '%s' \"\$OUT\" | grep -q '備份完成'"
check "auto/ 剩 2 份" \
  "[ \"\$(ls '$WORK/backups/auto' | grep -c '\.dump\$')\" = 2 ]"
check "手動備份未被修剪" "[ -f '$WORK/backups/twitch_20260101T000000Z.dump' ]"
check "無 .partial 殘留" \
  "[ -z \"\$(ls '$WORK/backups/auto' | grep partial || true)\" ]"
check "未設異地印警告" "printf '%s' \"\$OUT\" | grep -q '僅在本機'"

# --- dump 失敗：exit 非 0、不留半成品、不修剪 ---
if run_backup STUB_DUMP_FAIL=1 BACKUP_KEEP=1 >/dev/null 2>&1; then
  fail "dump 失敗應 exit 非 0"
else
  pass "dump 失敗 exit 非 0"
fi
check "dump 失敗後舊備份還在" \
  "[ \"\$(ls '$WORK/backups/auto' | grep -c '\.dump\$')\" = 2 ]"
check "dump 失敗無 .partial 殘留" \
  "[ -z \"\$(ls '$WORK/backups/auto' | grep partial || true)\" ]"

# --- 目錄缺關鍵表：判失敗 ---
if run_backup STUB_LISTING=empty >/dev/null 2>&1; then
  fail "目錄缺關鍵表應 exit 非 0"
else
  pass "目錄缺關鍵表 exit 非 0"
fi

# --- 整檔讀取失敗（截斷）：判失敗 ---
if run_backup STUB_CORRUPT=1 >/dev/null 2>&1; then
  fail "archive 損壞應 exit 非 0"
else
  pass "archive 損壞 exit 非 0"
fi

# --- DATABASE_URL host 不符：中止 ---
printf 'DATABASE_URL=postgresql://app:secret@otherhost:5432/twitchdb\n' \
  >"$WORK/twitch/.env"
if run_backup >/dev/null 2>&1; then
  fail "host 不符應 exit 非 0"
else
  pass "host 不符 exit 非 0"
fi

# --- CRLF 的 .env（Windows 編輯過）：備份成功、DB 名乾淨 ---
# 值尾不帶 ?query 才測得到：有 query 時 CR 會跟著 query 被切掉。
# 有引號時 CR 在收尾引號之後，只去引號或先去引號都會殘留。
for quote in '' '"' "'"; do
  printf 'PORT=4000\r\nDATABASE_URL=%s%s%s\r\nNODE_ENV=production\r\n' \
    "$quote" postgresql://app:secret@db:5432/twitchdb "$quote" \
    >"$WORK/twitch/.env"
  rm -f "$WORK/pg_dump.db"
  sleep 1 # 避免與前一份同秒同名
  if OUT=$(run_backup 2>&1); then
    pass "CRLF .env（引號：${quote:-無}）備份成功"
  else
    fail "CRLF .env（引號：${quote:-無}）備份失敗：$OUT"
  fi
  check "CRLF .env（引號：${quote:-無}）傳給 pg_dump 的 DB 名乾淨" \
    "printf twitchdb | cmp -s - '$WORK/pg_dump.db'"
done
printf 'DATABASE_URL=postgresql://app:secret@db:5432/twitchdb\n' \
  >"$WORK/twitch/.env"

# --- 異地掛勾：相對路徑拒絕；絕對路徑收到備份檔；失敗傳播 ---
if run_backup BACKUP_OFFSITE_CMD=relative/path >/dev/null 2>&1; then
  fail "異地相對路徑應 exit 非 0"
else
  pass "異地相對路徑 exit 非 0"
fi
cat >"$WORK/bin/offsite" <<'STUB'
#!/bin/sh
echo "$1" >"$OFFSITE_LOG"
[ -n "${OFFSITE_FAIL:-}" ] && exit 1
exit 0
STUB
chmod +x "$WORK/bin/offsite"
sleep 1 # 避免與前一份同秒同名
run_backup OFFSITE_LOG="$WORK/offsite.log" \
  BACKUP_OFFSITE_CMD="$WORK/bin/offsite" >/dev/null
check "異地程式收到備份檔路徑" \
  "grep -q 'auto_.*\.dump\$' '$WORK/offsite.log'"
sleep 1
if run_backup OFFSITE_LOG="$WORK/offsite.log" OFFSITE_FAIL=1 \
  BACKUP_OFFSITE_CMD="$WORK/bin/offsite" >/dev/null 2>&1; then
  fail "異地失敗應 exit 非 0"
else
  pass "異地失敗 exit 非 0"
fi

# --- crontab 範例：照抄的 BACKUP_* 設定要能備份成功 ---
# 範例若預設開著還沒裝的異地程式，腳本會在開頭就失敗，
# 排程每天都備不到。值不含空白，刻意不加引號讓它拆成多個參數。
CRON_ENV=$(grep '^BACKUP_[A-Z_]*=' "$HERE/../backup.cron.example" || true)
check "crontab 範例有預設的 BACKUP_* 設定" "[ -n \"\$CRON_ENV\" ]"
sleep 1
if OUT=$(run_backup $CRON_ENV 2>&1); then
  pass "照抄 crontab 範例的設定備份成功"
else
  fail "照抄 crontab 範例的設定備份失敗：$OUT"
fi

# --- env 範本：四個停用變數預設帶著 ---
# 新 VPS 還沒有備份；範本漏掉任一行，後端啟動後第一個台北
# 03:00 就會執行該項不可逆清除。
for line in CHEER_IDENTITY_RETENTION_DAYS=36500 \
  PRIVACY_AUDIT_IP_RETENTION_DAYS=36500 \
  ACCOUNT_DELETION_PURGE_ORPHAN_CHANNELS=false \
  ACCOUNT_DELETION_ANONYMIZE_CHANNELS=false; do
  check "env 範本預設帶 $line" "grep -qx '$line' '$HERE/../.env.example'"
done

# --- BACKUP_KEEP 驗證 ---
for bad in 0 abc; do
  if run_backup BACKUP_KEEP="$bad" >/dev/null 2>&1; then
    fail "BACKUP_KEEP='$bad' 應 exit 非 0"
  else
    pass "BACKUP_KEEP='$bad' exit 非 0"
  fi
done

echo
if [ "$FAILURES" -gt 0 ]; then
  echo "$FAILURES 項失敗"
  exit 1
fi
echo "全部通過"
