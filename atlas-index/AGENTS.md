# atlas-index

> 📁 **Monorepo 位置（2026-12-19）**：本專案位於 `atlas/` repo 的 `atlas-index/` 子目錄；指令請在 `atlas-index/` 目錄執行。下列 `~/workspace/atlas-index` 等舊路徑為 production clone 的歷史參考。

官方網站/文件站（靜態內容 + atlas-index/docs 商業文件）。

- 業務權益 SSOT: `docs/business/_tier-matrix.md`（與 go-member data-permission-matrix 對齊）
- 數量表述: 工具數不寫死（108+/33+/38+/5+/12+）
- 入口頁只放訪客需要的; 會員登入後深層文件遷至 go-member/docs

---

## ⚠️ 部署到 iMac 前必讀（部署 SOP — 避免反覆出錯）

> **🔴 本節是經多次部署錯誤後的 SSOT，每次部署前必看。任何變更須更新本節 + 同步到 `~/workspace/a2a-dev/docs/deployment/IMAC-DEPLOY-RUNBOOK.md`。**

### 路線真相（容易搞錯）

| 項目 | 真相 |
|---|---|
| iMac 對外入口頁 URL | `https://atlas.goluck.uk/` |
| iMac 服務端口 | `127.0.0.1:18090` (caddy) |
| iMac 對外目錄 | `~/code/atlas-onepager` (= **本 repo 的 clone**, `git remote = kaecer68/atlas-index`) |
| iMac 路徑運行身份 | LaunchAgent `com.goluck.atlas-onepager` (caddy) |
| cloudflared 入口頁路由 | `atlas.goluck.uk /` → `http://localhost:18090` |
| cloudflared atlas client 路由 | `/client\|admin\|api\|health\|streaming\|universe` → `http://localhost:18080` (atlas-go) |
| ⚠️ 切勿把 `/` 導向 :18080 | 否則會把 atlas client 觀測站顯示為入口頁 |

### 正確部署流程

```bash
# 1. MacBook 開發
cd ~/workspace/atlas-index
git add + git commit + git push origin master   # 或 PR merge

# 2. iMac pull
ssh kk@kimac
export PATH=/opt/homebrew/bin:$PATH
cd ~/code/atlas-onepager
git pull origin master

# 3. 若 styles/input.css 有變 → 重建 CSS
npm run build:css

# 4. ⚠️ CSS/JS 變更後必做 — bump query string 強制 miss Cloudflare 緩存
#    (CF 對靜態資源預設 max-age=14400, hit 到會拿到 8/20 之類的舊版)
#    改 index.html 與 privacy.html 內 styles.css?v= 為新值 (例: ?v=20260904b)
#    改其他 JS/asset 也同樣處理

# 5. caddy file_server 自動生效, **無需重啟**
# 6. 修改 Caddyfile 時需要重啟: launchctl kickstart -k gui/$(id -u)/com.goluck.atlas-onepager

# 7. ⚠️ 部署後必驗: curl -sS https://atlas.goluck.uk/styles/styles.css?v=<新值> | grep pt-40
#    若 grep 不到 pt-40 → CF 還在吐舊 CSS, 再 bump v= 或 purge CF cache
```

### 部署後必跑驗證（缺一不可）

```bash
# A. iMac 端 → 確認 iMac 拉到最新
ssh kk@kimac "cd ~/code/atlas-onepager && git log --oneline -1"
# 應為 MacBook 剛 push 的 commit

# B. iMac 本機 curl → 確認服務輸出
ssh kk@kimac "curl -sS http://127.0.0.1:18090/ | md5"
# 應與 MacBook master 的 index.html md5 一致

# C. 線上 curl → 確認 cloudflared 路由
curl -sS https://atlas.goluck.uk/ | md5
# 應與 (B) 一致

# D. 線上 HTTP headers → 確認瀏覽器緩存策略 (見下方)
curl -sI https://atlas.goluck.uk/
# 應有: cache-control: no-cache, no-store, must-revalidate
```

### ⚠️ 瀏覽器緩存策略（已固化於 Caddyfile）

**HTML（入口頁）** 必須每次都驗證，避免用戶看到舊版：
- `Cache-Control: no-cache, no-store, must-revalidate`
- `Pragma: no-cache`
- `Expires: 0`

**靜態資源（圖片 / CSS / JS）** 可以緩存 1 小時（CDN 友好）：
- `Cache-Control: public, max-age=3600, must-revalidate`
- 加上 `ETag` + `Last-Modified`（caddy file_server 自動提供）

如果修改 logo 或 CSS，建議在路徑加 `?v=YYYYMMDD` query string 強制 miss 緩存（CF 對 query string 是獨立 cache key）。

### 🚫 禁止事項

- ❌ 不要再以為「內容檔 `atlas-go-onepager-content-*.md` 同步」（此機制已廢除，該檔是開發檔被 Caddyfile 404 屏蔽）
- ❌ 不要在 `cloudflared` config 改 `atlas.goluck.uk` 路由
- ❌ 不要直接編輯 iMac 上的 `~/code/atlas-onepager` 工作目錄（會與 MacBook 衝突）
- ❌ 不要在 caddy 加長 HTML 緩存（會讓用戶在部署後看不到新版）

### 完整 SSOT 文件

- `~/workspace/a2a-dev/docs/deployment/IMAC-DEPLOY-RUNBOOK.md` — iMac 連線 + 完整服務 SOP
- `~/workspace/a2a-dev/docs/deployment/HERMES-ECOSYSTEM.md` — 三個 repo SSOT 對位
- `~/workspace/a2a-dev/docs/operations/iMac-RUNBOOK.md` — iMac 運維排障
- `~/.agents/skills/atlas-imac-runbook/SKILL.md` — 運維排障（互補）

### 已知小坑

- `npm run build` 會清掉 `dist/public/`，但不會 cp 子目錄（要手動 cp `assets/`）
- Cloudflare 對靜態資源預設 `max-age=14400` (4 小時) — 改 logo 需加 `?v=` query string
- iMac ssh 進去預設沒有 `/opt/homebrew/bin` (node/npm/psql 找不到)
- `git push` 時 iMac 會跳 `gh: command not found` 警告（無害，git push 仍成功）


### Updated 2026-08-20 — 追加事項

#### go-member 部署（也固化於此）

實際路徑: `~/workspace/go-member`（**不是** `~/goluckspace/go-member`，那是舊路徑已廢）

```bash
ssh kk@kimac
export PATH=/opt/homebrew/bin:$PATH
cd ~/workspace/go-member
git pull origin main
npm run build
# ⚠️ 子目錄不會被 cp, 需手動:
mkdir -p dist/public/assets/qr && cp src/public/assets/qr/*.png dist/public/assets/qr/
launchctl kickstart -k gui/$(id -u)/com.goluck.go-member
```

#### 緩存破圖修正（已套用）

修改圖/CSS 後, 加 `?v=YYYYMMDD` 強制 miss CF 緩存:
```html
<img src="/public/assets/qr/qr-discord.png?v=20260820" />
```

#### 登入頁 token 檢查（已實作）

login.html 已加 client-side JS:
- 檢查 `localStorage.getItem('go_member_token')`
- 解析 JWT exp 判斷是否過期
- 已登入 → `window.location.replace('/dashboard')`
- 未登入或過期 → 顯示登入頁

```js
const token = localStorage.getItem('go_member_token');
if (token && token.length > 20) {
  const parts = token.split('.');
  if (parts.length === 3) {
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (payload.exp && payload.exp * 1000 > Date.now()) {
      window.location.replace('/dashboard');
    }
  }
}
```
