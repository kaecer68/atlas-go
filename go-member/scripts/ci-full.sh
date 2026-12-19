#!/bin/bash
# ci-full — 本機端完整 CI 流程模擬
set -e

# ═════════════════════════════════════════════════════════════
# 生產主機護欄 + 真實副作用防護（2026-09-23 事故後新增）
#
# 事故實錄：在生產機（Mac Mini，自架 GitHub runner）跑 ci-full → 整合測試與
# smoke 載入真實 .env 的 Gmail 憑證 → **真的寄信**（每案例一封 admin「申請通知」
# 給 kaecer@gmail.com；welcome 信寄到 ci-full-<ts>@example.com 被 Gmail 退信，
# 退信又回到寄件者）→ 一分鐘 100+ 封進業主信箱。
#
# 兩層防護：
#   1) 【一律】關閉真實寄信：EMAIL_DISABLED=1（email.service.ts 會走 dev stub，
#      只 console.log 不真的寄）。CI 與互動執行都適用。
#   2) 【位置】生產機上禁止「互動式」執行；GitHub Actions 會設 CI=true，
#      屬合法路徑（但仍受第 1 層保護 → runner 也不再寄真信）。
#      真的必須在生產機手動跑時：A2A_ALLOW_PROD_CI=1 make ci-full
# ═════════════════════════════════════════════════════════════
export EMAIL_DISABLED=1
if [ -f "$HOME/.a2a/PRODUCTION_HOST" ] && [ "${CI:-}" != "true" ] && [ "${A2A_ALLOW_PROD_CI:-0}" != "1" ]; then
  echo "⛔ 這台是生產主機（偵測到 $HOME/.a2a/PRODUCTION_HOST）→ 拒絕互動式執行 ci-full。"
  echo "   原因：本 repo 的測試/smoke 會產生真實副作用（寄信、寫 DB、呼叫外部服務）。"
  echo "   請在複製機（MacBook）執行；若確實需要在生產機跑："
  echo "     A2A_ALLOW_PROD_CI=1 make ci-full"
  echo "   （真實寄信仍已被 EMAIL_DISABLED=1 關閉）"
  exit 1
fi

SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill $SERVER_PID 2>/dev/null || true
    wait $SERVER_PID 2>/dev/null || true
  fi
  # 收尾:清掉 vitest 殘留 worker(vitest 在 unhandled error 時可能不退出,
  # 殘留 worker 會與下一輪 ci-full 衝突 → 每次 ci-full 結束一律清乾淨)
  pkill -f "node \(vitest" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 143' TERM INT

echo "=============================================="
echo "  CI FULL — Local CI Pipeline Simulation"
echo "=============================================="

echo ""
echo "▶ [1/9] SSOT drift check (proto + tier permissions + quota anchors)"
# 1. proto drift(hermes-authz)
if [ -d "$HOME/workspace/hermes-authz" ] && [ -f "$HOME/workspace/hermes-authz/contracts/proto/member.proto" ]; then
  diff -q contracts/proto/member.proto "$HOME/workspace/hermes-authz/contracts/proto/member.proto" > /dev/null
  if [ $? -ne 0 ]; then
    echo "❌ proto drift detected(go-member vs hermes-authz)"
    echo "  Fix: cp contracts/proto/member.proto ~/workspace/hermes-authz/contracts/proto/member.proto"
    echo "        cd ~/workspace/hermes-authz && .venv/bin/python -m grpc_tools.protoc \\"
    echo "          -I contracts/proto --python_out=hermes_authz --grpc_python_out=hermes_authz contracts/proto/member.proto"
    exit 1
  fi
  echo "  ✅ proto in sync"
else
  echo "  ⚠️  hermes-authz not found, skip proto drift check"
fi

# 2. fixtures/tier-permissions.json drift
if [ -d "$HOME/workspace/hermes-authz" ] && [ -f "$HOME/workspace/hermes-authz/.venv/bin/python" ]; then
  bash scripts/sync-tier-permissions.sh > /dev/null
  echo "  ✅ fixtures/tier-permissions.json synced from hermes-authz"
else
  echo "  ⚠️  hermes-authz .venv not available, skip fixtures sync"
fi

# 3. quota SSOT-ANCHOR 內部一致性(grep 即可)
QUOTA_FILE="src/services/quota.service.ts"
MCP_ANCHOR=$(grep "SSOT-ANCHOR mcp_limits:" "$QUOTA_FILE" | head -1)
CHAT_ANCHOR=$(grep "SSOT-ANCHOR chat_limits:" "$QUOTA_FILE" | head -1)
if [ -n "$MCP_ANCHOR" ] && [ -n "$CHAT_ANCHOR" ]; then
  # 抽 ANCHOR tier keys 順序 vs dict tier keys 順序 (兩邊都只取 tier 名)
  # (dict 宣告是 `const MCP_LIMITS: Record<...>` — 無冒號在 MCP_LIMITS 後)
  ANCHOR_KEYS=$(echo "$MCP_ANCHOR" | grep -oE "(free|basic|pro|platinum)=" | sed "s/=$//" | tr "\n" "," | sed "s/,$//")
  ACTUAL_KEYS=$(grep -A 8 "^const MCP_LIMITS" "$QUOTA_FILE" | grep -oE "^[[:space:]]+(free|basic|pro|platinum):" | sed -E "s/^[[:space:]]+([a-z]+):/\1/" | tr "\n" "," | sed "s/,$//")
  if [ "$ANCHOR_KEYS" != "$ACTUAL_KEYS" ]; then
    echo "❌ MCP_LIMITS SSOT-ANCHOR tier 順序與 dict 不一致"
    echo "  ANCHOR: $ANCHOR_KEYS"
    echo "  ACTUAL: $ACTUAL_KEYS"
    exit 1
  fi
  echo "  ✅ quota SSOT-ANCHOR in sync with MCP_LIMITS/CHAT_LIMITS dict"
else
  echo "  ⚠️  quota SSOT-ANCHOR not found"
fi

echo ""
echo "▶ [2/9] Jev 契約檢查 (docs/jev/JEV-USAGE-CONTRACT.md)"
# 靜態 AST 檢查 C1–C5(UA/timeout/fail-open/choice criteria/jevkit 自測)。
# 本 repo 目前沒有任何 Jev(TypeSafe SystemOne)用法 → 這裡應 PASS。
# 目的是守門:未來新增呼叫 Jev 的程式碼若違反契約,會在 push 前就被擋下。
python3 scripts/jev-contract-check.py --root "$PWD"

echo ""
echo "▶ [3/9] TypeScript typecheck"
npm run typecheck

echo ""
echo "▶ [4/9] ESLint"
npm run lint

echo ""
echo "▶ [5/9] 確保 Postgres + Redis 可用"
# 若 5432/6379 已有服務(brew/docker 皆可)則直接使用, 不強制 docker-compose
if nc -z 127.0.0.1 5432 > /dev/null 2>&1 && nc -z 127.0.0.1 6379 > /dev/null 2>&1; then
  echo "  ✅ 偵測到既有 Postgres(:5432) + Redis(:6379), 直接使用"
else
  echo "  未偵測到服務, 嘗試 docker-compose..."
  if command -v docker-compose > /dev/null 2>&1; then
    docker-compose up -d postgres redis
  elif command -v docker > /dev/null 2>&1; then
    docker compose up -d postgres redis
  else
    echo "  ❌ 無 docker/docker-compose 且 5432/6379 無服務"
    echo "    請啟動 brew postgres/redis 或 docker daemon"
    exit 1
  fi
  echo "  waiting for postgres..."
  for i in {1..30}; do
    pg_isready -h localhost -p 5432 -U postgres > /dev/null 2>&1 && break
    sleep 1
  done
  sleep 2
fi

# 驗證 postgres 可連 (postgres:postgres)
if ! PGPASSWORD=postgres psql -h localhost -U postgres -d postgres -c "SELECT 1;" > /dev/null 2>&1; then
  echo "  ⚠️  postgres 連線失敗 (postgres:postgres@localhost:5432)"
  echo "    若本機是 brew postgresql@15(預設 user 是 $USER), 需先建 postgres role:"
  echo "      psql -d postgres -c \"CREATE ROLE postgres LOGIN SUPERUSER PASSWORD 'postgres';\""
  exit 1
fi
echo "  ✅ postgres 可連 (postgres:postgres)"

echo ""
echo "▶ [6/9] 建立 test DB(完全重置)+ 清 Redis login rate-limit keys"
# 清掉前一次失敗 run 殘留的 vitest worker(vitest 在 unhandled error 時可能不退出,
# 殘留 worker 會繼續跑測試 → 與本輪 DROP/FORCE 打架造成 500/401/timeout flake)
pkill -f "node \(vitest" 2>/dev/null || true
sleep 1
# 先 drop(如果有殘留 tables),再 create
# 終止殘留連線 + FORCE:測試中斷/殘留 worker 會讓 DROP 靜默失敗 → 髒 DB 疊加導致 flaky
PGPASSWORD=postgres psql -h localhost -U postgres -d postgres \
  -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='go_member_test' AND pid <> pg_backend_pid();" 2>/dev/null || true
PGPASSWORD=postgres psql -h localhost -U postgres -d postgres -c "DROP DATABASE IF EXISTS go_member_test WITH (FORCE);" 2>/dev/null || true
PGPASSWORD=postgres psql -h localhost -U postgres -d postgres -c "CREATE DATABASE go_member_test;" 2>/dev/null || true
# 清 Redis 測試殘留 key(測試環境雖已跳過 rate-limit,quota/bind-token 測試 key
# 仍會跨 run 累積 → 干擾後續跑批 → 全部清掉確保乾淨起跑)
redis-cli keys "login:*" 2>/dev/null | xargs -r redis-cli del 2>/dev/null || true
redis-cli keys "mcp:daily:*" 2>/dev/null | xargs -r redis-cli del 2>/dev/null || true
redis-cli keys "chat:weekly:*" 2>/dev/null | xargs -r redis-cli del 2>/dev/null || true
redis-cli keys "bind-token:*" 2>/dev/null | xargs -r redis-cli del 2>/dev/null || true
echo "  ✅ Redis test keys cleared"

# 清 uploads/logos 測試殘留檔案(admin-logos 測試上傳的 .png;保留預設 logo)
find uploads/logos -name '*.png' ! -name 'ATLAS-GO-0.png' -delete 2>/dev/null || true
echo "  ✅ uploads/logos test artifacts cleared"

echo ""
echo "▶ [7/9] 跑 migration + seed"
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/go_member_test npm run db:migrate
# seed:brand_assets 預設 logo 等 (測試需 brand_assets;來源不存在會跳過,不 crash)
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/go_member_test NODE_ENV=test JWT_SECRET=ci-test-secret-key-min-32-characters-long-xxxxxxx LOGO_SOURCE_PATH=/tmp/ci-logo.png npm run db:seed

echo ""
echo "▶ [8/9] Unit + integration tests"
# 清掉舊 build 殘留(dist/public 若缺新頁面會 shadow src/public 造成 500 flake)
rm -rf dist
npm run test:run

echo ""
echo "▶ [9/9] Production build + smoke test"
npm run build

# 確認 port free(SMOKE_PORT 可覆寫;預設 8093。worktree 與主 checkout
# 並行開發時,dev server 常駐 8093 → 以 SMOKE_PORT=8094 make ci-full 錯開)
SMOKE_PORT="${SMOKE_PORT:-8093}"
if nc -z 127.0.0.1 "$SMOKE_PORT" > /dev/null 2>&1 || lsof -nP -iTCP:"$SMOKE_PORT" -sTCP:LISTEN > /dev/null 2>&1; then
  echo "  ERROR: port $SMOKE_PORT is in use (SMOKE_PORT 可覆寫)"
  exit 1
fi

PORT="$SMOKE_PORT" \
GRPC_PORT="$((SMOKE_PORT + 100))" \
NODE_ENV=development \
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/go_member_test \
REDIS_URL=redis://localhost:6379 \
JWT_SECRET=ci-test-secret-key-min-32-characters-long-xxxxxxx \
ALLOWED_ORIGINS=http://localhost:3000 \
node dist/server.js &
SERVER_PID=$!

# wait for server ready
for i in {1..15}; do
  if curl -fsS "http://127.0.0.1:${SMOKE_PORT}/health" > /dev/null 2>&1; then
    break
  fi
  sleep 1
done

echo ""
echo "  smoke test:"
smoke_get() {
  local url="$1"
  local code
  code=$(curl -sS -o /dev/null -w "%{http_code}" "http://127.0.0.1:${SMOKE_PORT}$url")
  echo "    GET $url → $code"
  if [ "$code" != "200" ]; then
    echo "  ERROR: expected 200, got $code"
    exit 1
  fi
}

smoke_get "/health"
smoke_get "/"
smoke_get "/.well-known/openid-configuration"
smoke_get "/.well-known/jwks.json"
smoke_get "/apply"

# POST application with unique email
TS=$(date +%s)
CI_EMAIL="ci-full-${TS}@example.com"
echo "    POST /api/v1/applications ($CI_EMAIL):"
APP_CODE=$(curl -sS -X POST -H "Content-Type: application/json" \
  -d "{\"email\":\"$CI_EMAIL\",\"password\":\"CiFull!Test2026\",\"name\":\"CI Test\",\"phone\":\"0912345678\",\"gender\":\"male\"}" \
  -o /dev/null -w "%{http_code}" \
  http://127.0.0.1:${SMOKE_PORT}/api/v1/applications)
echo "      → $APP_CODE"
if [ "$APP_CODE" != "201" ]; then
  echo "  ERROR: expected 201, got $APP_CODE"
  exit 1
fi

echo ""
echo "=============================================="
echo "  ✅ CI FULL PASSED"
echo "=============================================="

# 寫入 ci-full stamp (pre-push hook 依賴:push 前必須有最新 stamp)
# git rev-parse --git-dir:主 checkout = .git/ 目錄;worktree = 各自的
# gitdir(/main/.git/worktrees/<name>),兩者皆可寫檔(worktree 的 .git 是檔案,不可 touch 進去)
STAMP_FILE="$(git rev-parse --git-dir 2>/dev/null)/ci-full.stamp"
if [ -n "$(git rev-parse --show-toplevel 2>/dev/null)" ]; then
  touch "$STAMP_FILE"
  echo ""
  echo "  ✔ ci-full stamp 已更新 ($STAMP_FILE)"
  echo "    (pre-push hook 會檢查此 stamp,確保 push 前 CI 是最新的)"
fi
