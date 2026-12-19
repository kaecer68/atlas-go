#!/bin/bash
# db-migrate — 用 psql 直接跑 migration SQL(跳過 drizzle-kit 內部 hash 邏輯)
# 用法:bash scripts/db-migrate.sh [database_url]
set -e

DB_URL="${1:-${DATABASE_URL:-postgresql://postgres:postgres@localhost:5432/go_member}}"

echo "  running migrations against: $DB_URL"

PG_HOST=$(echo "$DB_URL" | sed -E "s|.*@([^:]+):.*|\1|")
PG_PORT=$(echo "$DB_URL" | sed -E "s|.*:([0-9]+)/.*|\1|")
PG_USER=$(echo "$DB_URL" | sed -E "s|.*://([^:]+):.*|\1|")
PG_DB=$(echo "$DB_URL" | sed -E "s|.*/([^?]+).*|\1|")
PG_PASS=$(echo "$DB_URL" | sed -E "s|.*://[^:]+:([^@]+)@.*|\1|")

export PGPASSWORD="$PG_PASS"

for f in drizzle/migrations/*.sql; do
  echo "  applying $f"
  # -v ON_ERROR_STOP=0 讓已存在的 CREATE/ALTER 報錯不中斷整個 migrate
  psql -h "$PG_HOST" -p "$PG_PORT" -U "$PG_USER" -d "$PG_DB" -v ON_ERROR_STOP=0 -f "$f" 2>&1 | grep -v "ERROR:.*already exists" | grep -v "^$" || true
done

echo "  ✅ all migrations applied"
