#!/bin/bash
# install-hooks — 安裝 git hooks (pre-push CI 檢查 + .env 保護)
# 用法: bash scripts/install-hooks.sh  (或 make hooks)
set -e

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)

echo "安裝 git hooks 到 $REPO_ROOT/.git/hooks/"

# pre-push
cp "$REPO_ROOT/scripts/hooks/pre-push" "$REPO_ROOT/.git/hooks/pre-push"
chmod +x "$REPO_ROOT/.git/hooks/pre-push"
echo "  ✅ pre-push (CI 強制檢查 + .env 保護)"

echo ""
echo "完成!push 前會自動檢查 make ci-full 的 stamp。"
echo "首次使用: make ci-full 產生 stamp, 之後每次 push 前確保 CI 是最新的。"
