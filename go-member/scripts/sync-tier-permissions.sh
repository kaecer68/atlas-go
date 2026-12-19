#!/usr/bin/env bash
# sync-tier-permissions.sh — 從 hermes-authz 拉最新的 tier permissions JSON
# (失敗時保留既有 fixtures,允許 build 繼續;但 CI 會 fail 提醒開發者)

HERMES_DIR="${HERMES_AUTHZ_DIR:-$HOME/workspace/hermes-authz}"
OUTPUT="fixtures/tier-permissions.json"

if [ ! -d "$HERMES_DIR" ]; then
  echo "⚠️ hermes-authz not found at $HERMES_DIR"
  echo "   (保留既有 fixtures/tier-permissions.json)"
  echo "   若改動 hermes-authz/permissions.py 後未同步,CI 會 fail"
  if [ -f "$OUTPUT" ]; then
    exit 0
  else
    echo "❌ $OUTPUT 不存在且無法拉新版本"
    exit 1
  fi
fi

if [ ! -f "$HERMES_DIR/.venv/bin/python" ]; then
  echo "⚠️ hermes-authz .venv not found"
  if [ -f "$OUTPUT" ]; then
    exit 0
  else
    exit 1
  fi
fi

mkdir -p "$(dirname "$OUTPUT")"

echo "📋 從 hermes-authz 拉 TIER_PERMISSIONS → $OUTPUT"
"$HERMES_DIR/.venv/bin/python" "$HERMES_DIR/scripts/export-tier-permissions.py" > "$OUTPUT"
echo "  ✅ $OUTPUT"
echo ""
echo "驗證 JSON:"
echo "  tiers: $(jq -r '.tier_permissions | keys | join(", ")' "$OUTPUT" 2>/dev/null || echo '(jq 未安裝)')"
