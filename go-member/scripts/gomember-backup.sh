#!/bin/bash
# go-member iMac 定期備份 (2026-09-09 建立,規格對齊 atlas-backup)
# 每天 04:00 執行: go_member pg_dump + uploads + .env
# 失敗可見: log + last-status.json + Telegram 通知
set -euo pipefail

BACKUP_ROOT="/Users/kk/workspace/go-member-backups"
LOG_DIR="/Users/kk/.config/gomember-backup"
LOG_FILE="${LOG_DIR}/backup.log"
STATUS_FILE="${LOG_DIR}/last-status.json"
DATE=$(date +%Y%m%d-%H%M%S)
STAMP=$(date -u +%Y-%m-%dT%H:%M:%SZ)
MEMBER_DIR="/Users/kk/workspace/go-member"

mkdir -p "${BACKUP_ROOT}/pg" "${BACKUP_ROOT}/env" "${BACKUP_ROOT}/uploads" "${LOG_DIR}"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" >> "${LOG_FILE}"; }

notify_telegram() {
    local msg="$1"
    local token chat_id
    token=$(grep -E '^TELEGRAM_BOT_TOKEN=' ~/.config/atlas-go/.env | head -1 | cut -d= -f2- || true)
    chat_id=$(grep -E '^TELEGRAM_CHAT_ID=' ~/.config/atlas-go/.env | head -1 | cut -d= -f2- || true)
    if [ -n "${token}" ] && [ -n "${chat_id}" ]; then
        curl -s --max-time 10 -X POST "https://api.telegram.org/bot${token}/sendMessage" \
            -d chat_id="${chat_id}" -d text="${msg}" >/dev/null 2>&1 || true
    fi
}

fail() {
    log "❌ FAILED: $*"
    echo "{\"status\":\"failed\",\"error\":\"$*\",\"timestamp\":\"${STAMP}\"}" > "${STATUS_FILE}"
    notify_telegram "❌ go-member 備份失敗 (${DATE}): $*"
    exit 1
}

log "=== go-member 備份開始 ${DATE} ==="

# 0. DB 必須活著(pg0 hindsight;死了=事故,直接告警)
export PATH="$HOME/.pg0/installation/18.1.0/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! pg_isready -h localhost -p 5432 -q; then
    # 嘗試自動拉起(與 pg0-hindsight launchd 同邏輯,雙保險)
    if ! pg_ctl -D "$HOME/.pg0/instances/hindsight/data" start -l /tmp/pg0-hindsight.log >> "${LOG_FILE}" 2>&1; then
        fail "Postgres 未運行且無法啟動"
    fi
    log "⚠ Postgres 原本沒在跑,已自動拉起後繼續備份"
fi

# 1. go_member pg_dump (pg0 native instance, 非 docker)
export PGPASSWORD=postgres
if pg_dump -h localhost -p 5432 -U postgres -d go_member --no-owner > "${BACKUP_ROOT}/pg/go_member-${DATE}.sql" 2>>"${LOG_FILE}"; then
    SIZE=$(stat -f%z "${BACKUP_ROOT}/pg/go_member-${DATE}.sql")
    # 健全性檢查:dump 至少 10KB(空 dump 或中斷的 dump 要被看見)
    if [ "${SIZE}" -lt 10240 ]; then
        fail "go_member dump 異常小 (${SIZE} bytes),疑似備份失敗"
    fi
    ROWS=$(grep -c "^INSERT\|^COPY" "${BACKUP_ROOT}/pg/go_member-${DATE}.sql" || echo 0)
    log "✓ go_member dump ($(du -h ${BACKUP_ROOT}/pg/go_member-${DATE}.sql | cut -f1), ${SIZE} bytes)"
else
    fail "go_member pg_dump failed"
fi
unset PGPASSWORD

# 2. .env(含 secrets — 備份目錄權限鎖 700)
if cp "${MEMBER_DIR}/.env" "${BACKUP_ROOT}/env/env-${DATE}.txt" 2>>"${LOG_FILE}"; then
    chmod 600 "${BACKUP_ROOT}/env/env-${DATE}.txt"
    log "✓ .env backup"
else
    fail ".env backup failed"
fi

# 3. uploads(品牌 logo 等)
if [ -d "${MEMBER_DIR}/uploads" ]; then
    if rsync -az "${MEMBER_DIR}/uploads/" "${BACKUP_ROOT}/uploads/current/" 2>>"${LOG_FILE}"; then
        log "✓ uploads backup"
    else
        fail "uploads rsync failed"
    fi
fi

# ─── 清理過時備份(7 天保留,與 atlas-backup 一致) ───
find "${BACKUP_ROOT}/pg" -name "go_member-*.sql" -mtime +7 -delete 2>>"${LOG_FILE}"
find "${BACKUP_ROOT}/env" -name "env-*.txt" -mtime +7 -delete 2>>"${LOG_FILE}"
log "✓ 清理完成(保留 7 天)"

echo "{\"status\":\"ok\",\"timestamp\":\"${STAMP}\",\"dump_bytes\":\"${SIZE}\"}" > "${STATUS_FILE}"
log "=== go-member 備份完成 ${DATE} ==="
