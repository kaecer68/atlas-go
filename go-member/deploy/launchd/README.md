# deploy/launchd — 生產主機 launchd 的版控來源

這裡放**生產主機**（Mac Mini）`~/Library/LaunchAgents/` 的 launchd user agent 的版控副本。

| 檔案 | 對應生產檔案 | 用途 |
|---|---|---|
| `com.goluck.go-member.plist` | `~/Library/LaunchAgents/com.goluck.go-member.plist` | go-member REST :8093 + gRPC :50058 |

`com.goluck.go-member.plist` 是主機現行檔案的**逐字鏡像**（2026-10-01 讀取生產檔比對），
唯一差異是 log 路徑（見下）。用 `diff` 對主機檔案比對時，應該只看到那兩行：

```
$ diff ~/Library/LaunchAgents/com.goluck.go-member.plist deploy/launchd/com.goluck.go-member.plist
12,13c12,13
< <key>StandardOutPath</key><string>/tmp/gomember.log</string>
< <key>StandardErrorPath</key><string>/tmp/gomember.err</string>
---
> <key>StandardOutPath</key><string>/Users/kaecer/Library/Logs/go-member.out.log</string>
> <key>StandardErrorPath</key><string>/Users/kaecer/Library/Logs/go-member.err.log</string>
```

## 為什麼 log 要離開 `/tmp`

2026-10-01 事故（`member.goluck.uk` 502，約 2h38m）真因是主機缺
`~/workspace/go-member/dist/server.js`（`dist/` 在 `.gitignore`，主機必須自行建置）。
launchd job `state=exited` ＋ `KeepAlive=true` ⇒ 每 ~4 秒重試一次，
每次重試都跑 `scripts/start-host.sh`（含 `db-migrate.sh`）⇒ 靜默失敗 + 對生產 DB 反覆寫入。

`/tmp/gomember.{log,err}` 的問題：

- `/tmp` 是暫存目錄，內容不保證留存（重開機即失去），事故證據容易消失。
- `/tmp/gomember.err` 是唯一寫出真因（`MODULE_NOT_FOUND`）的地方 —— 放在會被清掉的位置，
  等於把診斷資訊放在最容易消失的角落。
- `~/Library/Logs/` 是 macOS 使用者 log 的標準位置，`~/Library` 也在一般備份範圍內。

## 部署方式（**由業主在獲授權後執行**；一般 agent 不得直接改生產 plist）

⚠️ 執行前先確認建置產物存在，否則新版的 `scripts/start-host.sh` 會直接 `exit 1`，服務不會起：

```bash
ssh kmacmini
cd ~/workspace/go-member
git pull --ff-only                       # 取得本次硬化後的 start-host.sh
ls -l dist/server.js || { npm ci && npm run build; }   # 缺檔就先建置

mkdir -p ~/Library/Logs                  # macOS 預設已有;保險用
cp deploy/launchd/com.goluck.go-member.plist ~/Library/LaunchAgents/com.goluck.go-member.plist

# 重新載入(先 bootout 再 bootstrap,避免舊 job 狀態殘留)
launchctl bootout  gui/$(id -u)/com.goluck.go-member 2>/dev/null || true
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.goluck.go-member.plist
launchctl kickstart -k gui/$(id -u)/com.goluck.go-member
```

> 若服務目前是「手動 `nohup node dist/server.js`」撐著（pid 不是 launchd 管的），
> 必須先停掉那個進程，否則 8093/50058 會 `EADDRINUSE`，launchd 版本起不來。

部署後驗證：

```bash
launchctl print gui/$(id -u)/com.goluck.go-member | grep -E 'state|runs|last exit'
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8093/health     # 期待 200
tail -n 20 ~/Library/Logs/go-member.err.log                                # 新 log 應開始寫入
ls -l /tmp/gomember.log /tmp/gomember.err                                  # 舊 log 不再變動
```

## 已知/刻意保留的行為

- **`KeepAlive=true` 保留**：這是自癒機制。事故的放大效果（每 ~4 秒跑一次 migration）
  已由 `scripts/start-host.sh` 的**前置檢查早於 migration** 解掉 —— 失敗時只印錯誤就 `exit 1`，
  不再碰 DB。若之後仍要進一步降低重試頻率，可另案加 `ThrottleInterval`（本 PR 未改語意）。
- **`EnvironmentVariables.PATH` 內含字面 `$HOME`**：launchd **不展開** `EnvironmentVariables`
  的值（本機實測：子行程看到的就是字面 `$HOME/.pg0/...`）。
  實務上不影響，因為 `scripts/start-host.sh` 自己 `export PATH=...`（那裡由 bash 展開）。
- **`WorkingDirectory` 必須是應用根目錄**：`dotenv` 預設讀 `$PWD/.env`
  （`src/config/index.ts:4` 呼叫 `config()`），而 `start-host.sh` 也會 `cd` 到該目錄。
