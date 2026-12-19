#!/bin/bash
# go-member host 啟動: 先套 migration, 再起 node (launchd 用)
#
# 2026-10-01 硬化(事故: member.goluck.uk 502; 真因 = 主機缺 dist/server.js):
#   ① 前置檢查放在**任何 DB 動作之前** ⇒ 缺建置產物就大聲失敗(exit 1)並印出修復指令,
#      不要讓 node 只吐 MODULE_NOT_FOUND 死在 launchd KeepAlive 的重試迴圈裡。
#      檢查在最前面還有第二個效果: 失敗重試迴圈不會反覆對生產 DB 跑 db-migrate.sh。
#   ② 缺 dist 選「大聲失敗」而非「自動建置」——本腳本是 launchd 啟動器, 每次(重)啟動都會
#      被執行; 自動建置會把「崩潰重試」變成「反覆建置」, 也讓部署與啟動的責任混在一起。
#      建置屬部署步驟: npm ci && npm run build(見 deploy/launchd/README.md)。
APP_DIR="${GO_MEMBER_APP_DIR:-$HOME/workspace/go-member}"
NODE_BIN="${GO_MEMBER_NODE_BIN:-/opt/homebrew/bin/node}"

export PATH=/usr/local/bin:$PATH:$HOME/.pg0/installation/18.1.0/bin

cd "$APP_DIR" 2>/dev/null || {
  echo "❌ [start-host] 找不到應用目錄: $APP_DIR" >&2
  echo "   修法: 確認部署路徑, 或用 GO_MEMBER_APP_DIR 指向正確的 checkout。" >&2
  exit 1
}

# ── 啟動前置檢查(必須在任何 DB / migration 動作之前) ──
if [ ! -f dist/server.js ]; then
  echo "❌ [start-host] 找不到建置產物: $APP_DIR/dist/server.js" >&2
  echo "   原因: dist/ 不在版控(.gitignore) → 主機必須自行建置, 部署時漏做就會缺檔。" >&2
  echo "   修法: cd $APP_DIR && npm ci && npm run build" >&2
  echo "   之後重啟: launchctl kickstart -k gui/\$(id -u)/com.goluck.go-member" >&2
  echo "   (本次啟動未執行 migration; 服務維持停止, 直到建置完成)" >&2
  exit 1
fi
if [ ! -x "$NODE_BIN" ]; then
  echo "❌ [start-host] 找不到可執行的 node: $NODE_BIN" >&2
  echo "   修法: 安裝 Node 22(brew install node), 或用 GO_MEMBER_NODE_BIN 指向實際路徑。" >&2
  exit 1
fi

set -a; [ -f .env ] && . ./.env; set +a
bash scripts/db-migrate.sh > /tmp/gomember-migrate.log 2>&1 || true
exec "$NODE_BIN" dist/server.js
