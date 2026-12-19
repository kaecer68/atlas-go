# go-member 處置與修復評估（Remediation Plan）

> 依據 2026-08-24 全面審計（後端 10 P1 / 13 P2 + 前端 5 P0 / 10 P1 / 13 P2 + E2E 實測 8 項）評估。
> 本文件對每一發現決定處置方向（修 / 緩解 / 接受 / 待決），並給出檔案層級修法、工作量與驗證方式。
> 執行規矩：branch → make ci-full 全綠 → PR + GitHub CI → merge（CONTRIBUTING.md）。

---

## 0. 處置原則

1. **先關洞，再整潔**：凡「可被外部/會員利用造成金流、越權、token 洩漏」的 → 歸 Sprint 0，獨立 PR，最快合併。
2. **後門不靠環境變數靠旗標**：mock 能力一律 `ENABLE_DEV_MOCKS` 顯式開啟，production 強制關閉（現行靠 NODE_ENV 判斷，預設 development = 危險）。
3. **商業決策項目不擅自決定**：文案方向、NewebPay 時程、docs 頁面、付款資訊呈現 → 列「待決」並給建議，等業主確認。
4. **每一修復都要有驗證**：單元/整合測試 + E2E 復驗，防止修 A 壞 B。
5. **文件漂移一併清**：AGENTS.md 與實際 repo 不符的 7 項，與代碼修復同步更新。

---

## 1. 需要業主/產品決策的項目（D-List，共 7 項）

| ID | 議題 | 現況 | 建議 | 影響哪些修復 |
|----|------|------|------|------------|
| D1 | 申請流程文案：審核制 vs 立即啟用 | login 頁說「審核後取得」、apply 成功頁說「立即啟用」 | 若維持白名單秒開 → 統一改「立即啟用」；若未來改人工審核 → 統一改「審核制」 | 前端 P0-3、E2E F2 |
| D2 | 內部端點（vip-room/quota/gRPC）的呼叫方清單 | hermes-authz、atlas、bot 都在呼叫 | 提供呼叫方清單與各自部署位置 → 我設計 `X-Internal-Key` 分配 | P1-1 |
| D3 | NewebPay 上線時程 | 已寫好 notify 但未啟用（NEWEBPAY_ENABLED） | 短期不上線 → 刪除/隱藏 checkout 的 alert 分支，保留後端 | P1-10、P2-9 |
| D4 | 付款資訊（銀行帳戶/LINE Pay/街口）目前空白 | checkout 顯示「帳戶待公布」 | 填真實帳戶（BANK_ACCOUNT 等 env）；未填則前端隱藏該付款方式 | E2E F8 |
| D5 | dashboard「docs 頁面」404 | 連結指向不存在的 /docs/* | 建 2 個靜態頁，或改成 <details> 展開，或連到 atlas 官網 | 前端 P1-7 |
| D6 | atlas-mcp token 顯示 | dashboard 把 access JWT 當 atlas-mcp token 顯示 | 短期改標籤「Access Token（暫用）」；長期接 atlas-mcp key API | 前端 P1-4 |
| D7 | admin 帳密 `admin@goluck.local` / `AdminPass!2026` 是否曾為真實憑證 | 目前 DB 不符（登入失敗） | 確認無用 → 直接移除 value 屬性；曾用過 → rotate + 查 git history 清除 | 前端 P0-1/P0-5 |

---

## 2. Sprint 0 — 部署安全組（阻擋項，建議 1-2 天，可分 4 個 PR）

### S0-1 【修】mock 後門改旗標控制（後端 P1-3、E2E 實測確認）
- **處置**：修（最高優先，已實測一般會員可免費開通）
- **修法**：
  - `src/config/index.ts`：加 `ENABLE_DEV_MOCKS: z.enum(["true","false"]).default("false")`；`NODE_ENV` 移除預設值（缺省即 throw，避免誤部署）。
  - `src/services/oauth-login.service.ts:271` `isDevMockEnabled()` → 改為 `env.ENABLE_DEV_MOCKS === "true"`（且 production 強制 false）。
  - `src/routes/payments.ts:150-153` mock-complete → `ENABLE_DEV_MOCKS` gate；保留時也要求 `order.userId === 呼叫者 userId`。
- **驗證**：新增測試「ENABLE_DEV_MOCKS 未設 → mock 端點 403/404；設定後僅能完成自己訂單」；E2E 復驗。
- **工作量**：S（0.5 天）

### S0-2 【修】內部端點 + gRPC 認證（後端 P1-1，含 invite link 洩漏、quota 操控、gRPC 管理寫入）
- **處置**：修（準 P0；先做「過渡相容」模式避免跨機協作斷線）
- **修法**：
  - 新增 `src/middleware/internal-auth.ts`：驗 `X-Internal-Key` header（env `INTERNAL_API_KEY`）。**過渡策略**：production 未設 key → 拒絕 internal 請求（fail closed）；非 production 未設 → 放行 + log warning。這樣 iMac 端（hermes-authz/atlas）更新前不炸，production 上線前必須設好。
  - 掛到 `vip-room-internal.ts`、`quota.ts` 全部 handler；`src/grpc/server.ts` 加 metadata interceptor（同 key）。
  - `quota` 的 tier 改由伺服器從 DB 解析（不信任呼叫方自報）——見 S1-4。
- **驗證**：測試「無 key → 401/403；錯誤 key → 403；正確 key → 200」；gRPC 同。
- **工作量**：M（1 天）。**待 D2 確認呼叫方清單後分配 key。**

### S0-3 【修】OAuth social 回跳 open redirect + token 洩漏（後端 P1-2）
- **處置**：修
- **修法**：
  - `src/services/oauth-login.service.ts:263`：redirect 白名單（與 `login.html getSafeRedirect()` 同一邏輯搬到 server：同源 path 或 `atlas.goluck.uk/*`），白名單外 → 回預設 `/dashboard`。
  - `src/routes/oauth-login.ts:120-124`：token 不再放 query string → 改放 **URL fragment**（`#token=...`，不進伺服器日誌/Referer），前端讀 fragment 存 storage 後 `history.replaceState` 清掉。
- **驗證**：測試「redirect=evil.com → 回 /dashboard；同源 redirect 正常；callback URL 不含 ?token=」。
- **工作量**：S（0.5 天）

### S0-4 【修】JWT：移除 HS256 fallback + 公開預設 secret + compose 補 RS256 私鑰（後端 P1-4）
- **處置**：修
- **修法**：
  - `src/utils/crypto.ts:170-174`：刪除 HS256 分支（僅留 RS256；若需 legacy 相容 → 只接受明確 `JWT_ALLOW_HS256_LEGACY=true` 且 production 無效）。
  - `docker-compose.yaml:45` / `.env.example:18`：JWT_SECRET 改 `${JWT_SECRET:?必填}`（不留公開預設值）；compose 加 JWT_PRIVATE_KEY_PATH 範例（volume 掛載 PEM）。
- **驗證**：測試「HS256 簽的 token 被拒」「RS256 正常」「production 無私鑰 → 啟動即 throw（現有行為保留）」。
- **工作量**：S

### S0-5 【修】Admin stored XSS（後端 P1-5）＋ 硬編碼憑證移除（前端 P0-1/P0-5）
- **處置**：修
- **修法**：
  - `src/admin/index.html`：users/roles/tiers/religions/oauth clients 表格（2157、2213 等處）統一改用既有 `escapeHtml()`（1877 已有，只缺套用）；所有 `onclick="...('${...}')"` 內插值一律 escape。
  - 915/920 行移除 `value="admin@goluck.local"` / `value="AdminPass!2026"`；login form 清空。
  - `src/app.ts` CSP：`scriptSrc` 移除 `'unsafe-inline'` 改 nonce（或先移除 `scriptSrcAttr` 的 unsafe-inline，分兩步降低風險）。
- **驗證**：新增 html-structure 測試「admin 頁不包含 AdminPass / admin@goluck」「users 表格模板含 escapeHtml」；手動注入 displayName 含 `<img onerror>` 在 admin 開用戶列表不觸發。
- **工作量**：M（1 天）

### S0-6 【修】內部資訊洩漏：admin users/:id 回傳 passwordHash（後端 P1-10）
- **處置**：修（小）
- **修法**：`src/routes/admin.ts:190-201` 改白名單 select（email/name/displayName/tier/status/…），passwordHash/verificationToken/resetToken/loginAttempts 永不回傳。
- **驗證**：測試 admin GET users/:id 回應不含 passwordHash。
- **工作量**：S

---

## 3. Sprint 1 — 流程與資料一致性組（建議 1-2 天，2-3 個 PR）

### S1-1 【修】banned/suspended 用戶仍可取得/使用 token（後端 P1-6）
- **處置**：修
- **修法**：`social-auth.service.ts:149-191` processOAuthUser 補 `status`/`bannedAt` 檢查（與 oauth-login 對齊）；`user.service.ts verifyAccessToken` 同補（authenticate 路徑）。
- **驗證**：測試「banned 用戶 social login → 拒；banned 用戶持既有 access token → 401」。
- **工作量**：S

### S1-2 【修】refresh token 可當 access token + 登出無法撤銷（後端 P1-7）
- **處置**：修（先堵 typ 洞，denylist 列 Sprint 2）
- **修法**：`crypto.ts` signJwt 加 `typ` claim（access/refresh/id）；`verifyJwt(token, typ)` 檢查 `payload.typ === typ`，access 驗證拒絕 refresh typ。
- **驗證**：測試「refresh token 放 Authorization → 401」。
- **工作量**：S

### S1-3 【修】OAuth authorize 死流程（後端 P1-8）
- **處置**：修（依 D 決策可調整優先級；若 atlas SSO 尚未接 OAuth，可列 Sprint 2）
- **修法**：`oauth.ts` authorize 未登入時 redirect 到存在的 `/login?redirect=...`（非 /auth/login）；補 PKCE 支援（code_challenge 驗證）。state 綁定與 session cookie 屬較大工程 → Sprint 2。
- **驗證**：測試「未登入 → 302 到 /login；登入後 → code 回 redirect_uri」。
- **工作量**：M

### S1-4 【修】配額原子化 + tier 由伺服器解析（後端 P1-9）
- **處置**：修（配合 S0-2）
- **修法**：`quota.service.ts:60-88` recordMcpCall 改 Redis Lua（INCR + 比較原子）；tier 由 DB（GetMembership）解析，不接受 body/query 自報。
- **驗證**：測試「並發 100 請求不超賣」「tier=platinum 自報無效」。
- **工作量**：M

### S1-5 【修】E2E 資料流 bug：申請名稱丟失（E2E F1，兩份報告未涵蓋）
- **處置**：修
- **修法**：`application.service.ts:62` submit 同時寫 `name` 與 `displayName`（users.display_name）；或 profile 讀取 fallback `name`。建議前者（資料正確性）。
- **驗證**：E2E 申請 → profile.displayName 顯示名稱。
- **工作量**：S

### S1-6 【修】JWT claims 與 profile 不一致（E2E F4）
- **處置**：修
- **修法**：找出 login JWT 組 claim 的來源（tier=basic/7 天 vs DB free）→ 統一以 DB user row 為唯一來源；加整合測試「JWT claims === profile/membership 回應」。
- **驗證**：新申請用戶 login → JWT tier 與 /profile、/membership 一致。
- **工作量**：S

### S1-7 【修】密碼規則前後端不一致（E2E F3、前端 P1-2）
- **處置**：修（建議採「8 碼 + 字母 + 數字」雙向一致）
- **修法**：`apply.js:138` 加 `/[a-zA-Z]/ && /[0-9]/` 檢查；`applications.ts` schema password 加 regex（同時檢查 register route 是否同 schema）；login 無需改。
- **驗證**：單元測試 schema「aaaaaaaa 拒絕」「a1234567 通過」；E2E 復驗。
- **工作量**：S

### S1-8 【修】登入自動跳轉尊重 ?redirect=（前端 P0-2）＋ token URL 清理（E2E F5、後端 P2-5）
- **處置**：修
- **修法**：`login.html:14-32` 已登入跳轉改 `getSafeRedirect() || '/dashboard'`（函式提前宣告）；`dashboard.html` 載入後 `history.replaceState` 清除 `?token=`。
- **驗證**：E2E「帶 redirect 參數登入 → 到 redirect 目的地；dashboard URL 無 token」。
- **工作量**：S

### S1-9 【修】文案矛盾統一（前端 P0-3、E2E F2）
- **處置**：待 D1 決策；建議採「立即啟用」並同步改 login.html:118 與 apply.html:191-211、apply-success.html。
- **工作量**：S

### S1-10 【修】checkout 未設定付款資訊（E2E F8）+ NewebPay alert（前端 P1-10）
- **處置**：待 D3/D4；未填 BANK_ACCOUNT 時前端隱藏該付款方式與「帳戶待公布」；alert 改 inline 訊息。
- **工作量**：S

### S1-11 【修】zod 缺欄位回英文「Required」（E2E F7）
- **處置**：修（小）
- **修法**：`app.ts` validation error handler 統一 map：`message === "Required"` → `此欄位為必填`（或各 schema 的必填欄加 errorMap）。
- **驗證**：測試缺 name → 中文訊息。
- **工作量**：S

### S1-12 【修】VIP CTA placeholder + 過期判斷（前端 P1-5/P1-6）＋ docs 404（P1-7，待 D5）
- **處置**：修（P1-5/P1-6 直接做；P1-7 待 D5）
- **修法**：`dashboard.html:88` `vipEligible = !expired && ...`；「查看通知」改 disable + 「即將上線」；docs 連結改 <details> 或建頁。
- **工作量**：S

---

## 4. Sprint 2 — 體質組（P2 全清單，可分 2-3 個 PR）

| 發現 | 處置 | 修法摘要 | 工作量 |
|------|------|---------|--------|
| 後端 P2-1 帳號列舉 + forgot-password 無 rate limit | 修 | forgot-password 套 loginRateLimit 同款 per-email + per-IP；register 衝突訊息統一 | S |
| 後端 P2-2 登入無 per-IP 限制 | 修 | loginRateLimit 加 per-IP 30/min（Redis key `login:ip:<ip>`） | S |
| 後端 P2-3 OAuth 無 PKCE/nonce、social-auth 無 state | 修 | authorize 支援 code_challenge；social-auth 驗 state | M |
| 後端 P2-4 Google email_verified 未檢查 | 修 | email_verified !== true → 拒絕登入/綁定 | S |
| 後端 P2-6 平台綁定搶綁 | 修（緩解） | bind 端點限 bot（Internal-Key）；用戶綁定走 bind-token | M |
| 後端 P2-7 付款並發 race + 金額未核對 | 修 | `UPDATE ... WHERE status='pending'` 條件更新 + rowCount；notify 比對 Amt/MerchantID | M |
| 後端 P2-8 郵件 HTML 注入 | 修 | email.service 動態值 escape（或純文字版） | S |
| 後端 P2-9 notify 30 天硬編碼 | 修 | 改用 CYCLE_DAYS[cycle] | S |
| 後端 P2-10 CSP 過寬 | 修 | scriptSrc nonce/hash；移除 scriptSrcAttr unsafe-inline | M |
| 後端 P2-11 trustProxy | 修 | 依部署設 trustProxy:1 + rate-limit key 用真實 IP（配合 S0-2 部署確認） | S |
| 後端 P2-12 audit log | 修（緩解） | admin_audit_logs 表記錄 role 變更/訂單確認/ban；其餘操作後續補 | M |
| 後端 P2-13 compose DB 綁 0.0.0.0 零密碼 | 修 | 綁 127.0.0.1；redis requirepass；compose 不暴露 DB | S |
| 前端 P1-1 btn-page class | 修 | 改 page-btn | S（可併 Sprint 0/1） |
| 前端 P1-3 confirm 內部備註 | 修 | 改乾淨文案 | S |
| 前端 P1-8 訂單表格分頁 | 修 | 仿 usersPagination | M |
| 前端 P1-9 apply OAuth 與表單重疊 | 待決（D8） | 移除按鈕或整合 OAuth 建帳號；至少刪 dead comment | S |
| 前端 P2-1~P2-13 | 修（分批） | 連結/語意/樣式/SSOT 定價 API（P2-5 需後端 pricing 端點，M） | S×10 |

---

## 5. 接受 / 緩解項（不做或延後，附理由）

| 項目 | 處置 | 理由 |
|------|------|------|
| 後端 P2-5 refresh token 全改 httpOnly cookie | 緩解（Sprint 2 之後） | 需 CSRF 防護配套，且 login 流程已用 localStorage；先做 S1-2 typ 檢查堵主要洞 |
| 前端 P2-7 login 預填 email 隱私 | 接受（改 sessionStorage 為 S 級，可併 Sprint 2） | 低風險，公用電腦情境罕見 |
| 前端 P2-11「了解諮詢額度」按鈕 | 接受/順手修 | 純多餘按鈕 |
| 契約漂移 6 項（AGENTS.md 引用不存在檔案） | 修（文件，S） | 更新 AGENTS.md 移除不存在引用、補註 config SSOT；.env.ports 刪除或標 deprecated |
| membership.ts TIER_PERMISSIONS 歷史副本 | 接受 | CI ssot-check 已護欄，移除需跨 repo 協調（hermes-authz） |

---

## 6. 執行順序與 PR 規劃

```
PR-1 (Sprint 0) S0-1 mock 旗標 + NODE_ENV 無預設          ← 先做，阻擋項
PR-2 (Sprint 0) S0-3 open redirect + token fragment
PR-3 (Sprint 0) S0-4 JWT HS256 移除 + compose secret
PR-4 (Sprint 0) S0-5 admin XSS + 硬編碼憑證 + CSP
PR-5 (Sprint 0) S0-2 internal-auth + S0-6 admin 洩漏      ← 需 D2 呼叫方清單
PR-6 (Sprint 1) S1-1/2/4 認證與配額（banned/typ/quota）
PR-7 (Sprint 1) S1-5/6/7/11 資料一致性（displayName/JWT/密碼/zod）
PR-8 (Sprint 1) S1-8/9/10/12 + 前端 P1 小項（redirect/文案/checkout/VIP）
PR-9 (Sprint 2) 後端 P2 分批（rate limit 強化 → 付款 race → audit log → CSP/trustProxy）
PR-10 (Sprint 2) 前端 P2 分批 + 文件漂移更新
```

每 PR 後：`make ci-full` 全綠 + 對應新測試通過 + PR 給 code-reviewer（kimi-k3 高風險 PR 審查）。

---

## 7. 驗證總清單（修復完成的定義）

- [ ] mock-complete / mock OAuth 在無旗標環境 403/404；有旗標只能完成自己訂單
- [ ] internal 端點無 key → 401/403；gRPC 同
- [ ] `?redirect=evil.com` → 回 dashboard；callback URL 無 `?token=`
- [ ] HS256 token 被拒；compose 無預設 secret
- [ ] admin 用戶列表注入 payload 不執行；admin 頁原始碼無憑證
- [ ] banned 用戶 social login / 持舊 token 都被拒
- [ ] refresh token 不能當 access token
- [ ] 申請後 profile.displayName 有值；JWT claims 與 profile 一致
- [ ] 純字母/純數字密碼被拒（前端+後端）
- [ ] 缺欄位錯誤訊息為中文
- [ ] E2E 全流程（申請→登入→dashboard→checkout→下單）復驗通過（Playwright 截圖）
