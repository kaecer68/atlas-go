# Atlas × Go Member 整合交接報告

> 最後更新：2026-08-22
> 負責範圍：atlas 前端會員 UX、go-member 會員/管理中心 menu、跨域返回防禦、CI/部署規矩

---

## 1. 登入整合（Track A）

- atlas `client_web` / `admin_web` 頂部 top bar 由 `shared_web/static/js/services/auth.js` 的 `renderTopBar()` 動態渲染。
- 未登入顯示 marketing menu +「Login」按鈕；已登入顯示 member menu（控制台 / 會員權益 / 升級 VIP Room / 私人 AI 機器人）。
- 不強迫登入：僅 `portfolio`、`premium` 頁面被 `login-gate.js` 擋住；其餘頁面公開瀏覽。
- 20 分鐘閒置提醒：`client_web/static/js/services/idle-monitor.js` + `login-reminder-modal.js`，未登入才彈，24h 內不重複。

### 1.1 重要連結契約

| 來源 | 文字 | href |
|---|---|---|
| atlas marketing menu | 社群學習 | `https://member.goluck.uk/login?redirect=<currentUrl>` |
| atlas member menu | 控制台 | `https://member.goluck.uk/dashboard` |
| atlas member menu | 會員權益 | `https://member.goluck.uk/dashboard#membership` |
| atlas member menu | 升級 VIP Room | `https://member.goluck.uk/dashboard#vip` |
| atlas member menu | 私人 AI 機器人 | `https://member.goluck.uk/dashboard#bot` |
| go-member dashboard nav | 台股觀測 | `https://atlas.goluck.uk/client/home` |
| go-member admin sidebar | 台股觀測後台 | `https://atlas.goluck.uk/admin/home` |

> 兩端 menu 都是**純 `<a href>` 外部跳轉**，不做 iframe / postMessage，減少跨域耦合。

---

## 2. 品牌 Logo（Track B）

- go-member `brand_assets` table 儲存多個 logo；透過 `GET /api/v1/brand/active-logo` 取得當前啟用 logo。
- Admin CRUD：`src/routes/admin-logos.ts`（`GET/POST /api/v1/admin/logos`、`POST /api/v1/admin/logos/:id/activate`）。
- Admin UI：`src/admin/index.html` 的「品牌資源」頁面。

### 2.1 Multipart 欄位順序契約（M2 修復）

`@fastify/multipart` 的 `request.parts()` 在真實 app 會 hang，因此 `/api/v1/admin/logos` 必須：
1. 先用 `request.file()` 取檔案；
2. **檔案欄位必須出現在 `name`、`slug`、`isActive` 之後**；
前端 `<form>` 與測試都要遵守此順序。

---

## 3. 跨域返回防禦修復

### 問題

從 atlas 點 member menu 進入 go-member 後，按瀏覽器「返回上一頁」回 atlas，曾有機率出錯。

### 根因

atlas `client_web/static/js/main.js` 的 `popstate` handler：
- 沒有檢查 state 是否屬於 atlas，導致跨域返回時可能誤觸 `switchPage`；
- 沒有處理 `pageshow` bfcache，導致頁面從快取恢復後狀態過舊。

### 修復

1. `history.pushState` / `replaceState` 加上 `__atlas: true` namespace；
2. `popstate` handler 只處理 `e.state.__atlas === true` 的 state；
3. 加上 `pageshow` listener，bfcache 恢復時重新 `renderNavState()`。

```js
window.addEventListener('popstate', function(e) {
  if (e.state && e.state.page && e.state.__atlas === true) {
    switchPage(e.state.page, true);
  }
});

window.addEventListener('pageshow', function(e) {
  if (e.persisted) { renderNavState(); }
});
```

---

## 4. CI / 測試紀律

### 4.1 本地強制規矩

- `make ci-full` 會更新 `.git/ci-full.stamp`；
- `pre-push` hook 會擋「最新 commit 晚於 stamp」的 push；
- 直接 push main 只警告，但仍建議走 branch → PR。

### 4.2 rate limit 測試穩定性

go-member 有三層 login rate limit：
1. `setupRateLimit`（IP 60/min middleware）；
2. `loginRateLimit`（preHandler）；
3. `user.service.login()` 內建 `login:<email>` 5次/60s。

**測試環境三層全跳**：`NODE_ENV === 'test'` 時短路。production 維持防護。

---

## 5. iMac 部署真相源

- go-member iMac 服務：`launchd com.goluck.go-member`，跑 `node dist/server.js` on :8093；
- 資料庫：pg0 hindsight instance（非 brew postgresql@16）；
- 靜態檔：production 讀 `dist/public` 與 `dist/admin/index.html`，改 `src/public` / `src/admin` 必須 `npm run build`；
- atlas iMac：OrbStack container `atlas-go-imac`，backend build 後重建。

---

## 6. 已知限制 / 下次接手注意

1. `@fastify/multipart` `request.parts()` 在真實 app hang，logo 上傳欄位順序要嚴守；
2. atlas 與 go-member 是不同域名，menu 用純外部連結，任何跨域 postMessage 都要額外安全審查；
3. 本專案沒有 `src/public/admin.html`，admin dashboard 在 `src/admin/index.html`；
4. 新增外部連結 menu 時，記得把 selector 改為 `[data-tab]` / `[data-page]`，避免綁定到沒有 data 屬性的 `<a>`。
