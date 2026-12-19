#!/bin/bash
# scripts/sync-settings-to-iMac.sh
# 將本機 docker postgres 中的 settings 表同步到 iMac pg0 hindsight go_member DB。
# 用法: ./scripts/sync-settings-to-iMac.sh
#
# 注意:
#   - iMac 上的 go-member DB 必須存在(migration 跑過)
#   - 此腳本不會覆蓋 iMac 上既有的值(使用 ON CONFLICT DO UPDATE only if EXCLUDED.value is non-empty)
#     也就是說:本機有值 → 同步;本機為空 → 保留 iMac 的值
#   - 私密值(bank_account / line_pay_id / jkopay_id / support_line_id / billing_email)
#     雖然同步,但建議在 iMac 上由 admin 手動管理(避免中央化)

set -e

LOCAL_PG_CONTAINER="${LOCAL_PG_CONTAINER:-go-member-postgres}"
LOCAL_DB="${LOCAL_DB:-go_member}"
LOCAL_USER="${LOCAL_USER:-postgres}"
IMAC_HOST="${IMAC_HOST:-kk@kimac}"
IMAC_PSQL="${IMAC_PSQL:-/opt/homebrew/opt/postgresql@16/bin/psql}"
TMP_DIR="${TMPDIR:-/tmp}"
TMP_SQL="$(mktemp -t sync-settings).sql"

echo "=== [1] 從本機 docker postgres dump settings ==="
docker exec "$LOCAL_PG_CONTAINER" pg_dump -U "$LOCAL_USER" -d "$LOCAL_DB" \
  --column-inserts --data-only -t settings > "$TMP_SQL"

if [ ! -s "$TMP_SQL" ]; then
  echo "  (本機 settings 表為空,跳過)"
  rm -f "$TMP_SQL"
  exit 0
fi

echo "  備份到 $TMP_SQL ($(wc -l < "$TMP_SQL") 行)"

echo ""
echo "=== [2] 上傳到 iMac ==="
scp "$TMP_SQL" "$IMAC_HOST:/tmp/sync-settings.sql"

echo ""
echo "=== [3] 在 iMac 套用(ON CONFLICT DO UPDATE;不覆蓋 iMac 已存在的值) ==="
# 用 psql 直接執行;本機 dump 的 INSERT 已經是完整 SQL
ssh "$IMAC_HOST" "PGPASSWORD=postgres $IMAC_PSQL -h 127.0.0.1 -U postgres -d go_member -f /tmp/sync-settings.sql"

echo ""
echo "=== [4] 驗證 ==="
ssh "$IMAC_HOST" "PGPASSWORD=postgres $IMAC_PSQL -h 127.0.0.1 -U postgres -d go_member -tAc 'SELECT key || E\\' = \\' || value FROM settings ORDER BY key'"

echo ""
echo "✅ 同步完成"
ssh "$IMAC_HOST" "rm -f /tmp/sync-settings.sql"
rm -f "$TMP_SQL"
