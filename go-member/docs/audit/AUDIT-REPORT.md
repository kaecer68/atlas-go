# go-member 全面審計總報告

- 審計日期：2026-08-24
- 範圍：後端安全/架構、前端 UI/UX（靜態 + 實機 E2E 操作全流程）
- 方法：三軌並行 — (A) 後端逐檔審計（deepseek-v4-flash）、(B) 前端靜態審計（MiniMax-M3）、(C) 實機 E2E 操作驗證（prime-agent 本體 + Playwright，實際跑 申請→登入→dashboard→checkout→下單→admin 流程）
- 詳細報告：
  - 後端：[audit/backend-audit.md](backend-audit.md)（P0=0 / P1=10 / P2=13 / 文件漂移 7）
  - 前端：[audit/frontend-static-audit.md](frontend-static-audit.md)（P0=5 / P1=10 / P2=13 / 優點 17）
  - E2E 截圖：[audit/shots/](shots/)（8 張流程截圖）

---

## 一、執行摘要

系統整體架構中上：分層清楚、Argon2id/上傳防護/速率限制（實測 login 連錯 2 次即 429）到位、頁面視覺一致性佳。但有 **3 類高危問題** 需要在對外正式部署前處理：

### 🔴 準 P0（部署到公網前必修）

| # | 問題 | 實測證據 |
|---|------|---------|
| 1 | **開發後門可被一般會員利用**：`/api/v1/payments/mock-complete` 只擋未登入，任何註冊用戶拿自己的 token 就能把自己訂單標記已收款、免費開通會員；mock OAuth 可偽裝任意 email。僅以 `NODE_ENV=production` 關閉（預設 development） | ✅ 已實測成功：用測試帳號 token 呼叫回 `付款成功(mock),會員已開通` |
| 2 | **內部端點零認證**：`/api/v1/internal/vip-room/*` 洩漏任意用戶 VIP 頻道 invite link（=未付費入場券）、`/api/v1/internal/quota/*` 可操控配額、gRPC 全部 RPC（含管理寫入）無 auth interceptor | ✅ 已實測：無 token 直接 200/404（端點完全開放），且 dev 模式 500 回應洩漏原始 SQL |
| 3 | **OAuth open redirect + token 洩漏**：`/api/v1/auth/oauth/:provider?redirect=https://evil.com` 登入後 302 把 access token 送到攻擊者網域 | ✅ 已實測：redirect 參數原樣帶入 mock-google 流程 |
| 4 | **Admin 後台登入表單硬編碼憑證**：`admin@goluck.local` / 密碼直接寫在 `src/admin/index.html` 的 input value，頁面原始碼可見 | ✅ 已實測：/admin 打開即預填（目前 DB 密碼不符登不上，但憑證已曝光） |
| 5 | **Admin 面板 stored XSS**：用戶 displayName 未 escape 進 innerHTML，可偷 admin_token | 靜態證據（後端 P1-5） |

### 🟠 使用者流程斷點（E2E 實測確認）

| # | 問題 | 影響 |
|---|------|------|
| F1 | **申請寫 `users.name`、個資讀 `display_name`** → 申請時填的顯示名稱永久丟失，profile 永遠 null | 資料流 bug，dashboard/後台顯示名稱空白 |
| F2 | **文案矛盾**：apply 頁說「經審核後收到 token」、成功頁說「立即啟用」、login CTA 說「審核後取得」| 使用者無所適從（前端 P0-3，E2E 複核屬實）|
| F3 | **密碼規則不一致**：UI 寫「含字母與數字」，後端只驗長度 8 → 純字母 `aaaaaaaa` 申請成功 | 安全 + 信任問題（E2E 實測成功註冊）|
| F4 | **JWT 宣告與 profile 不一致**：申請後 JWT 寫 tier=basic + 7 天到期，但 `/profile` 回 free、`/membership` 回 expired | 額度判斷依賴哪個就會出錯 |
| F5 | **access token 掛在 `/dashboard?token=` URL 且載入後未清除**（會進瀏覽器歷史/Referer/日誌）| token 洩漏面（後端 P2-5，E2E 確認 URL 未被 replaceState 清掉）|
| F6 | **login 自動跳轉忽略 `?redirect=`** → Track A SSO handoff 跨服務導流被打斷 | 前端 P0-2 |
| F7 | **zod 缺欄位錯誤回原始英文「Required」**（自定義中文訊息只覆蓋格式錯誤）| 錯誤格式契約不一致 |
| F8 | **checkout 銀行轉帳「帳戶待公布」、工作室/LINE「未設定」就上線** | 付款流程死路（E2E 截圖證據）|

---

## 二、分級統計（三軌合計）

| 來源 | P0 | P1 | P2 | 其他 |
|------|----|----|----|------|
| 後端安全/架構 | 0（3 項準 P0）| 10 | 13 | 文件漂移 7 |
| 前端靜態 UI/UX | 5 | 10 | 13 | 優點 17 |
| E2E 實機（本體）| — | 4 項新發現（F1/F3/F4/F7）| — | 流程截圖 8 |

## 三、修復優先順序建議

**Sprint 1（部署阻擋項）**
1. mock-complete / mock OAuth 改為「明確 feature flag（如 `ENABLE_DEV_MOCKS=1`）才啟用」，不靠 NODE_ENV；或註冊時直接不掛路由
2. 內部端點 + gRPC 加 internal API key / metadata auth；vip-room invite link 視為敏感資料
3. OAuth redirect 參數白名單驗證；登入成功跳轉尊重 `?redirect=`
4. 移除 admin/index.html 硬編碼憑證；修 admin stored XSS（displayName escape）
5. JWT_SECRET 移除 docker-compose 公開預設值、移除 HS256 fallback
6. 申請流程 name→display_name 寫入修正 + JWT/profile tier 一致化 + 密碼規則前後端對齊

**Sprint 2（體驗）**：文案矛盾統一（apply/login/apply-success 三處說法擇一）、checkout 未設定付款資訊不上線、dashboard token URL 清除、帳號列舉防護、refresh token 撤銷機制

**Sprint 3（體質）**：P2 13+13 項（CSP 收緊、trustProxy、audit log、SSOT 漂移清理：AGENTS.md 提及的 contracts/openapi/member-zenith.yaml 不存在、.env.ports gRPC port 殘留錯誤值）

## 四、優點（值得保留）

- Argon2id 參數符合規格；上傳有 magic bytes + 大小 + 路徑穿越防護
- OAuth auth-code 一次性 + 過期 + redirect_uri 精確比對
- 登入 rate limit 實測有效（比文件更嚴格）
- 前端視覺一致性佳、品牌 logo 動態化、申請→啟用流程順暢（見 shots/）
