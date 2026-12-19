# go-member 安全 PR 審查報告

審查人: kimi-k3 (安全審查) | 日期: 2026-08-24
範圍: PR #13 `fix/20260824-dev-mock-gate` (3701893) 與 PR #15 (4245f06 + 18bb221, 疊在 PR-1 之上)
方法: `gh pr diff` 全文審查 + repo 原始碼上下文核對 + Node 實測 sanitizeRedirect 攻擊向量 + GitHub CI 狀態查驗(兩 PR 皆全綠)

---

## PR #13 — fix(security): 開發後門改 ENABLE_DEV_MOCKS 旗標控管

### 結論: ✅ APPROVE

fail-closed 設計正確,測試覆蓋閘門正/反案例,無安全阻擋項。

### 逐項發現

| # | 嚴重度 | 檔案:行號 | 問題 | 建議 |
|---|--------|-----------|------|------|
| 13-1 | ✅ 良好 | src/config/index.ts:7-8 | NODE_ENV 移除預設值,缺省啟動即 zod parse 失敗 → 進程崩潰。已核對所有部署入口:Dockerfile:20 `ENV NODE_ENV=production`、CI workflow (test/development)、.env.example、docker-compose 均顯式設定,fail-closed 完整 | 無 |
| 13-2 | ✅ 良好 | src/config/index.ts:92-94 | `isDevMocksEnabled()` 用嚴格 `=== "true"` 比對,任何其他值(含 "1"/"TRUE"/未設)皆關閉 — fail closed | 無 |
| 13-3 | ✅ 良好 | src/routes/payments.ts:151-164 | mock-complete:旗標關 → 404(端點隱匿);開 → 只能完成自己訂單。已核對 authenticate middleware 回傳 `{ userId, email }` (user.service.ts:416),型別吻合;preHandler hook (payments.ts:27-32) 涵蓋此路由,未認證時 callerUserId=undefined → 403,fail closed | 無 |
| 13-4 | ℹ️ 資訊 | src/config/index.ts:10 | `ENABLE_DEV_MOCKS: z.string().optional()` 進了 zod schema 但 helper 直接讀 process.env,schema 條目實際無作用(註解已說明是為測試動態切換) | 可接受;或刪除 schema 條目避免誤以為有集中校驗 |
| 13-5 | ℹ️ 資訊 | tests/integration/mock-gate.test.ts | withMockFlag 用 try/finally 動態改 process.env,依賴 vitest `fileParallelism: false`;未來若開平行,env 切換會跨檔案競爭 | 在測試檔註解已提及,建議 CI 鎖定 fileParallelism 設定 |
| 13-6 | ℹ️ 資訊(既有問題,非本 PR 引入) | src/routes/payments.ts:28 | preHandler 用 `request.url.includes("/newebpay-notify")` 判斷跳過認證 — url 含 query string,可用 `?x=/newebpay-notify` 跳過 authenticate。對 mock-complete 仍 fail-closed(403),但 checkout 等其他路由會因 request.user undefined 回 500 | 開 follow-up ticket:改用 `request.routeOptions.url` 精確比對 |

### 小結
修復方向正確:把「隱含的 NODE_ENV 預設 development」改成「顯式旗標 + 啟動 fail-closed」,並加上訂單歸屬檢查。5 個閘門測試涵蓋旗標關(404/403)、旗標開但他人訂單(403)、自己訂單(200),驗證充分。

---

## PR #15 — fix(security): OAuth 回跳 redirect 白名單 + CI 穩定性強化

### 結論: ❌ REQUEST CHANGES(1 個 Critical 繞過 + 2 個 Medium)

白名單思路與三層防禦架構正確,但 `sanitizeRedirect` 的「檢查 raw、回傳 normalized」不對稱,存在**點段(dot-segment)正規化繞過**,攻擊者仍可拿到協定相對 redirect 把 access token 送到任意外部網域 — 這正是本 PR 宣稱要修掉的漏洞。CI 強化部分的 zombie worker 清理實測為靜默 no-op。

### 逐項發現

#### 🔴 15-1 Critical — sanitizeRedirect 點段正規化繞過(open redirect + token 竊取未被修復)

- **檔案**: src/utils/redirect.ts:13-16(相對路徑分支)
- **問題**: 檢查的是**輸入** `raw.startsWith("/") && !raw.startsWith("//")`,回傳的卻是 **WHATWG URL 正規化後**的 `u.pathname + u.search + u.hash`。WHATWG URL parser 會把 `%2e`/`%2e%2e`/`..` 當點段解析並收合,正規化後的路徑**可以用 `//` 開頭**,繞過 raw 檢查。
- **Node 實測(與 PR 內實作逐字相同的函數)**:

  ```
  sanitizeRedirect("/..//evil.com")        => "//evil.com"
  sanitizeRedirect("/%2e%2e//evil.com")    => "//evil.com"
  sanitizeRedirect("/./%2e%2e//evil.com")  => "//evil.com"
  sanitizeRedirect("/%2e%2e//anything.example/") => "//anything.example/"
  ```

- **攻擊鏈**: `GET /api/v1/auth/oauth/mock-google/callback?...&redirect=%2F..%2F%2Fevil.com` → sanitizeRedirect 回傳 `//evil.com` → oauth-login.ts:121-123 拼出 `Location: //evil.com?token=<accessToken>&new=...` → 瀏覽器視為協定相對 URL → **302 到 https://evil.com,access token 隨 query 外洩**。三層防禦(state 建立、callback 回傳、route redirect)全部呼叫同一個有洞的函數,防禦縱深形同單層。
- **為何 CI 全綠仍漏**: 新增測試只覆蓋 `https://evil.com`、`//evil.com`、`/\evil.com`、控制字元,未覆蓋點段正規化向量。
- **建議修法**(任選其一,建議 1+3):
  1. 對**回傳值**再檢查: `const out = u.pathname + u.search + u.hash; if (out.startsWith("//")) return null;`
  2. 輸入層拒絕點段: raw 含 `..`(含 `%2e` 編碼形式)直接 return null
  3. 補測試向量: `/..//evil.com`、`/%2e%2e//evil.com`、`/./%2e%2e//evil.com` → 預期 null(fallback /apply-success)
- **備註**: atlas 絕對 URL 分支回傳 raw 不受影響 — 瀏覽器解析 `https://atlas.goluck.uk/%2e%2e//evil.com` 時點段只收合 path,host 已由 authority 固定,無法逃出 atlas 網域(已實測)。

#### 🟡 15-2 Medium — token 拼接破壞含 query/hash 的合法 redirect

- **檔案**: src/routes/oauth-login.ts:122-123, 173-174
- **問題**: `(safeRedirect || "/apply-success") + "?token=" + ...` 用字串硬接。unit test 明確允許 `/apply?x=1#h` 與帶 query 的 atlas URL 通過白名單,拼接後:
  - `/apply?x=1` → `/apply?x=1?token=...` → token 變成參數 x 的值,落地頁 `params.get("token")` 拿不到
  - `/apply#h` → token 進 fragment
  - `https://atlas.goluck.uk/client/home?foo=1` → 同上,SSO handoff 壞掉
- **影響**: 功能性 bug(不洩漏給第三方,但 SSO 流程對帶參數的合法 redirect 失效)
- **建議**: 用 URL API 組裝: `const u = new URL(safe, base); u.searchParams.set("token", ...); u.searchParams.set("new", ...)`,atlas 分支同理回傳 `u.toString()`

#### 🟡 15-3 Medium — ci-full.sh 的 zombie worker pkill 實測無效

- **檔案**: scripts/ci-full.sh:13(cleanup)與:113(step 5)
- **問題**: `pkill -f "node (vitest"` — pattern 含未配對的 `(`,實測(macOS 與 Linux procps 同樣行為):
  ```
  $ pgrep -f "node (vitest"
  pgrep: Cannot compile regular expression `node (vitest' (parentheses not balanced)  # exit=2
  ```
  regex 編譯失敗 → pkill 不殺任何行程 → 錯誤被 `2>/dev/null || true` 吞掉 → **本 PR 想修的 zombie worker flake 根因依然存在**,兩處 pkill 皆為 no-op。
- **建議**: 改成 `pkill -f "vitest" || true`(或 `pkill -f "node.*vitest"`),並在 CI log 印出 pkill exit code 便於驗證;若要保留括號語意需正確跳脫/補齊

#### 🟢 15-4 Low — atlas 分支回傳未正規化的 raw

- **檔案**: src/utils/redirect.ts:19-21
- **問題**: atlas 分支 `return raw` 原樣回傳,例如 `https://atlas.goluck.uk/x HTTP/1.1`(含空格,空格 ≥32 未被控制字元檢查攔下)會原樣進 Location header。瀏覽器會 percent-encode 空格、留在 atlas 網域,無逃逸風險,但與相對分支「回傳正規化結果」行為不一致
- **建議**: 回傳 `u.toString()`(順便修好 15-2)

#### 🟢 15-5 Low — 白名單過嚴的邊界(非漏洞,部署注意)

- `https://ATLAS.goluck.uk/x`(大寫)、`https://atlas.goluck.uk:8443/x`(非預設 port)、`//atlas.goluck.uk` 全部 fallback — fail closed,方向正確,但若未來 atlas 用非標準 port 部署需注意

#### ℹ️ 15-6 資訊 — token 走 URL query(既有設計,非本 PR 引入)

- access token 放在 302 Location 的 query string,會進瀏覽器歷史、Referer、server access log。atlas handoff 同理。屬既有架構,建議後續評估 fragment 或 postMessage 傳遞

### CI 變動其餘部分評估(安全面)

| 變動 | 評估 |
|------|------|
| `pg_terminate_backend` + `DROP DATABASE ... WITH (FORCE)` | ✅ 安全,只作用於 go_member_test,且 psql 連線參數固定 localhost |
| 清 Redis `mcp:daily:*` / `chat:weekly:*` / `bind-token:*` | ✅ 安全,CI 專用 script,不影響 production key namespace |
| `find uploads/logos -name '*.png' ! -name 'ATLAS-GO-0.png' -delete` | ✅ 可接受,僅 CI 環境;建議確認 CI 上該目錄無非測試資料 |

---

## 總結

| PR | 結論 | 關鍵 |
|----|------|------|
| #13 dev-mock 旗標 | ✅ **APPROVE** | fail-closed 正確、測試充分;僅資訊級建議 |
| #15 redirect 白名單 | ❌ **REQUEST CHANGES** | **Critical 15-1**: sanitizeRedirect 檢查 raw 卻回傳正規化結果,`/..//evil.com` 或 `/%2e%2e//evil.com` 可繞過白名單產生協定相對 `//evil.com?token=...`,open redirect + access token 竊取**未被修復**;另需修 15-2 token 拼接、15-3 無效 pkill |

**合併建議**: PR #13 可先合併(獨立有效);PR #15 需修正 15-1/15-2/15-3 並補點段向量測試後再審。注意 PR #15 疊在 PR #13 之上(含相同 config/payments/mock-gate 變更),PR #13 先進 main 可讓 PR #15 diff 收斂。


---

## 複審(2026-08-24 第二輪,commit 1f3aaed)

針對第一輪 3 項修復逐條驗證:

| 項目 | 結果 | 驗證方式 |
|------|------|----------|
| 🔴 15-1 點段穿越繞過 | ✅ **已修復** | Node 實測新版函數:`/..//evil.com`、`/%2e%2e//evil.com`、`/./%2e%2e//evil.com`、`/%2E%2E//evil.com`、`/a/../../..//evil.com`、`/%2e%2e//atlas.goluck.uk.evil.com/` **全部回 null**;15 個攻擊向量全數擋下,合法路徑(/apply、/apply?x=1、atlas URL)正常保留。輸出端二次檢查 `out.startsWith("//")` 方向正確 |
| 🟡 15-2 token 拼接 | ✅ **已修復(相對路徑分支)** | sanitizeRedirect 移除 hash + buildTokenRedirectUrl 用 `&` 拼接;integration 測試 `/apply?x=1` → `/apply?x=1&token=` 正確;token 加 encodeURIComponent |
| 🟡 15-3 pkill regex | ✅ **已修復** | 實測:`\(` 跳脫後 regex 編譯通過(exit 1 = 無匹配,不再是 exit 2 = 編譯錯誤),且能正確匹配 process title 為 `node (vitest 3)` 的進程(vitest worker 實際 process title 格式) |

新增測試覆蓋:unit 4 條穿越向量 + 2 條 hash 移除;integration 2 條穿越 + 1 條 query 拼接。GitHub CI 於 1f3aaed 全綠(5/5 checks pass)。

### 殘留發現(不阻擋合併)

| # | 嚴重度 | 檔案 | 問題 | 建議 |
|---|--------|------|------|------|
| 15-7 | 🟢 Low | src/utils/redirect.ts atlas 分支 | atlas 分支仍 `return raw`,hash 未剝除 — `https://atlas.goluck.uk/x#frag` 通過白名單後,buildTokenRedirectUrl 會把 token 拼到 fragment 後面(`...#frag?token=...`),atlas 端讀 search 拿不到 token → SSO handoff 對帶 hash 的 atlas URL 失效。**僅功能邊界問題**:token 留在信任網域,無第三方洩漏 | follow-up:atlas 分支也回傳正規化結果 `u.origin + u.pathname + u.search`(順便統一兩分支行為) |

### 複審結論

| PR | 結論 |
|----|------|
| #13 dev-mock 旗標 | ✅ **APPROVE**(維持) |
| #15 redirect 白名單 (1f3aaed) | ✅ **APPROVE** — 3 項阻擋問題全部修復且實測驗證通過,僅餘 1 個 Low 功能邊界建議 follow-up |

**合併順序建議**: #13 先進 main → #15 rebase 後合併(#15 疊在 #13 之上,rebase 後 diff 會收斂為純 redirect + CI 變更)。


---

# 第三輪審查(PR #16 / #17 / #18,2026-08-24)

審查人: kimi-k3 | 方法: `gh pr diff` 全文 + repo 原始碼交叉核對(欄位可控性溯源:DB schema → 公開 API → admin 渲染 sink)

## PR #16 — 移除 JWT HS256 fallback + 不留公開 secret

### 結論: ✅ APPROVE

### 逐項發現

| # | 嚴重度 | 檔案:行號 | 問題 | 建議 |
|---|--------|-----------|------|------|
| 16-1 | ✅ 良好 | src/utils/crypto.ts:159-175 | HS256 分支移除後只接受 RS256,無 alg-confusion 面。**既有 token 影響評估:簽章路徑 (signJwt→getKeyPair) 本來就只出 RS256,HS256 是純驗證端 fallback — 正規簽發的 token 不受影響**,被拒的只有「舊版 HS256 token」與「用公開 JWT_SECRET 偽造的 token」,後者正是修復目的。取捨正確 | 無 |
| 16-2 | ✅ 良好 | docker-compose.yaml | `JWT_SECRET: ${JWT_SECRET:?...}` 未設即啟動失敗,fail-closed;新增 HS256-forged-token-must-fail 測試 | 無 |
| 16-3 | ℹ️ 資訊 | src/config/index.ts:21 | JWT_SECRET 已無任何程式碼使用(crypto 全面 RS256),但 zod schema 仍 min(32) 必填 + compose 強制 — 死設定 | 可改 optional 或加註保留原因(防未來誤用);不阻擋 |
| 16-4 | 🟢 Low(既有) | src/utils/crypto.ts:83-95 | RS256 key 仍 lazy-load:production 未設私鑰時**能開機**,首次 JWT 操作才 throw → 登入全 500。非本 PR 引入,但 compose 現在允許 `JWT_PRIVATE_KEY_PATH` 為空字串預設,誤部署情境更近了 | follow-up:buildApp() 啟動時 eager `getKeyPair()` 一次,production 缺 key 直接開不了機 |

## PR #17 — admin 後台 stored XSS + 硬編碼憑證移除 + CSP 收緊

### 結論: ❌ REQUEST CHANGES(2 個 High 漏網 sink — 本 PR 宣稱修 stored XSS,但最大兩個使用者可控 sink 沒修到)

已修部分正確(escapeHtml 涵蓋 `&<>"'`、五張表 + modal header、硬編碼帳密移除、CSP 加 objectSrc/baseUri/frameAncestors),但全檔掃描 18 個 innerHTML sink 後發現:

| # | 嚴重度 | 檔案:行號(pr-17) | 問題 | 建議 |
|---|--------|-----------|------|------|
| 17-1 | 🔴 **High** | src/admin/index.html:2242-2243(sessions 表) | `${session.ipAddress}` 與 **`${session.userAgent}` 未 escape**。userAgent 溯源:auth.ts:83 / oauth-login.ts:115,167 / social-auth.ts:26,40 — **登入/ OAuth callback 時原樣存 request header,公開端點、無任何驗證**。攻擊鏈:註冊免費帳號 → 帶惡意 UA 登入(種 payload)→ admin 打開 Sessions 頁 → innerHTML 注入 → CSP 仍允許 unsafe-inline script → **admin 工作階段被劫** | sessions 表所有欄位套 escapeHtml |
| 17-2 | 🔴 **High** | src/admin/index.html:2843-2858(viewUser modal 明細格) | PR 只 escape 了 modal **header**(displayName/email/avatarLetter),同一 modal 的 detail-grid 裡 **`${user.name}`、`${user.nickname}`、`${user.phone}`、第二處 `${user.email}` 未 escape**。溯源:`users.name`/`phone` 來自**公開註冊** POST /api/v1/applications(applicationSchema:name max 100 / phone max 20,無 HTML 字元過濾,application.service.ts:62-64 原樣寫入)→ 無需帳號即可種 stored XSS,admin 點「查看」即觸發。**這正是本 PR 要修的洞,只修了一半** | modal 內所有 user 欄位套 escapeHtml;並掃 modal 其餘區塊(出生資訊等下游欄位) |
| 17-3 | 🟡 Medium | src/admin/index.html:1751-1768(bindings 表) | `b.email`、`b.platformUserId`(×2)、`b.platform` 未 escape。platformUserId/displayName 經 platforms-internal bind flow 由 bot 平台側資料寫入(Telegram/Discord 顯示名稱可被攻擊者控制) | 套 escapeHtml |
| 17-4 | 🟢 Low | src/admin/index.html:2338, 2535(viewReligion/viewTier modal) | religion/tier 的 name/displayName/description 未 escape — 但資料由 admin 自己建立(admin→admin),風險低;與本 PR 已修模式不一致 | 一併補齊 |
| 17-5 | 🟢 Low | src/admin/index.html:1879 | `escapeHtml(s)`: `if (!s) return ''` → `escapeHtml(0)` 回空字串,sortOrder=0 之類會渲染空白 | 改 `if (s === undefined \|\| s === null) return ''` |
| 17-6 | ℹ️ 資訊 | src/app.ts:52-55 | CSP 已加 objectSrc 'none' / baseUri 'self' / frameAncestors 'self' ✅;但 scriptSrc/scriptSrcAttr 仍 'unsafe-inline'(有 TODO 註明)— 在 unsafe-inline 存在期間,任何殘留注入點都可直接執行 script,17-1/17-2 因此是實際可利用而非理論 | 維持 TODO 排程;先修 17-1/17-2 |
| 17-7 | ℹ️ 資訊 | tests/unit/html-structure.test.ts | 新測試只驗證「已修的表有 escapeHtml」,無法防 17-1/17-2 這類漏網。建議加反向掃描測試:列出所有 innerHTML sink,断言其中 `${...}` 插值必含 escapeHtml(白名單豁免純數字/日期/enum) | follow-up |

## PR #18 — 內部端點 + gRPC 加 X-Internal-Key 認證 + admin 洩漏修復

### 結論: ❌ REQUEST CHANGES(1 個 Medium:內部路由漏網;過渡策略本身合理)

| # | 嚴重度 | 檔案:行號 | 問題 | 建議 |
|---|--------|-----------|------|------|
| 18-1 | 🟡 **Medium** | src/routes/platforms-internal.ts(全檔未改) | **漏網:檔案自我描述「內部 API(給 bot 服務端用)…不需登入」的 `/api/v1/platforms/internal/*` 沒有加 requireInternalKey**(quota.ts / vip-room-internal.ts 有加)。殘留風險可控 — 唯一端點 bind-token/redeem 有一次性 5 分鐘 token 保護,匿名者無法直接利用 — 但與本 PR「內部端點一律加 key」的政策不一致,且該檔註解自己寫「未來可加 bot API key header 強化」= 就是這個 PR 該做的事 | `fastify.addHook("preHandler", requireInternalKey)` 兩行補上 + 一條測試 |
| 18-2 | ✅ 良好 | src/middleware/internal-auth.ts | 過渡策略合理:production 未設 key → 403 fail-closed;非 production 放行+warn 不擋開發;safeEqual 常數時間比較;schema min(16) | 無 |
| 18-3 | 🟢 Low | src/grpc/server.ts:91-95 | gRPC wrapper 用 `key !== expectedKey` **一般字串比較**,與 REST 端 safeEqual 不一致(內網 + 高熵 key,實際 timing 風險低) | 共用 safeEqual 保持一致 |
| 18-4 | 🟢 Low | src/grpc/server.ts:80-95 | wrapper 假設 unary `(call, callback)` 簽名 — 目前 13 個 handler 全 unary(已核對)✅,但未來加 streaming RPC 會靜默失效 | 註解提醒或加 proto 層斷言 |
| 18-5 | ℹ️ 資訊 | 部署協調 | production 設了 INTERNAL_API_KEY 後,hermes-authz / atlas-mcp / bot **必須同時帶 X-Internal-Key**,否則全部 403 → 權限查詢斷線。部署順序:先設 key(消費端先帶)再上架,或短暫依賴「未設 key 放行」窗口。**需寫進 IMAC-DEPLOY-RUNBOOK** | 部署文件補 rollout 順序 |
| 18-6 | ✅ 良好 | src/routes/admin.ts:197-208 | admin user detail 改白名單剔除(passwordHash/verificationToken/resetToken/loginAttempts/bannedBy/bannedAt),token 類敏感欄位不再外洩;測試涵蓋未設 key 放行 / 設 key 後無 header 403 / 錯 key 403 / 對 key 放行 / quota 同受保護 | 無 |

## 第三輪總結

| PR | 結論 | 關鍵 |
|----|------|------|
| #16 JWT HS256 移除 | ✅ **APPROVE** | 簽章本來就只出 RS256,移除驗證端 fallback 不影響合法 token;compose fail-closed 正確 |
| #17 admin XSS | ❌ **REQUEST CHANGES** | **17-1/17-2 兩個 High**:sessions 表 userAgent(公開登入可種)與 viewUser modal 明細格 name/nickname/phone(公開註冊可種)未 escape — stored XSS 直達 admin,且 CSP 仍 unsafe-inline 可完整利用 |
| #18 internal-auth | ❌ **REQUEST CHANGES** | **18-1 Medium**:`platforms-internal.ts` 整檔漏加 X-Internal-Key(政策不一致,修復僅兩行);過渡策略與測試本身良好 |

**優先序建議**: #16 可直接合併;#17 補 escapeHtml(sessions 表 + viewUser modal 明細格 + bindings 表)再審;#18 補 platforms-internal 兩行再審。


---

## 第四輪複審(PR #17 commit f1bd5b9 / PR #18 commit 4c33e53,2026-08-24)

### PR #17 複審: ✅ APPROVE

| 原發現 | 結果 | 驗證 |
|--------|------|------|
| 🔴 17-1 sessions 表 userAgent | ✅ 已修 | `${escapeHtml(session.userAgent \|\| '-')}`(diff 確認) |
| 🔴 17-2 viewUser modal 明細格 | ✅ 已修 | name/nickname/phone/第二處 email/birthTime/gender/religion 全數 escapeHtml(diff 逐行確認) |
| 🟡 17-3 bindings platformUserId | ✅ 已修 | title 屬性與內容雙處 escapeHtml |
| 測試 | ✅ 已補 | html-structure.test.ts 補 5 條斷言(session.userAgent/user.name/user.nickname/user.phone/b.platformUserId);CI 全綠(296 tests) |

複審後全檔重掃 18 個 innerHTML sink,殘留未 escape 項目均為低風險類別,不阻擋合併:
- 🟢 Low: sessions 表 `session.ipAddress` — request.ip 來自 socket(未設 trustProxy,已 grep 確認),客戶端無法偽造;**若未來加 trustProxy 會變成可控,屆時需補 escape**
- 🟢 Low: bindings 表 `b.email`(zod email 格式約束)、orders 表 tier/amount/status(server enum)、logos 表 l.publicUrl/l.id(admin 上傳)
- 🟢 Low: viewReligion/viewTier modal(admin→admin 自控資料,原 17-4)
- 🟢 Low: escapeHtml 的 `if (!s)` falsy bug 仍在(17-5,cosmetic)

### PR #18 複審: ✅ APPROVE

| 原發現 | 結果 | 驗證 |
|--------|------|------|
| 🟡 18-1 platforms-internal 漏掛 key 閘門 | ✅ 已修 | `fastify.addHook("preHandler", requireInternalKey)` 加入,bot redeem 端點納管(diff 確認) |
| 🟢 18-3 gRPC wrapper 非恒時比較 | ✅ 已修 | gRPC 端補 safeEqual,與 REST 同標準(diff 確認) |
| 測試 | ✅ | CI 全綠(299 tests) |

殘留(不阻擋):ℹ️ 18-5 部署協調 — production 上 INTERNAL_API_KEY 時,hermes-authz/atlas-mcp/bot 必須**同步**帶 X-Internal-Key,否則全部 403 斷線;請確保已寫入 IMAC-DEPLOY-RUNBOOK 的 rollout 順序(消費端先帶 key → server 再設 key,或利用非 production 放行窗口)。

### 四輪審查最終狀態

| PR | 最終結論 |
|----|----------|
| #13 dev-mock 旗標 | ✅ APPROVE(第一輪) |
| #15 redirect 白名單 | ✅ APPROVE(第二輪複審通過,已合併) |
| #16 JWT HS256 移除 | ✅ APPROVE(第三輪) |
| #17 admin XSS | ✅ APPROVE(第四輪複審通過) |
| #18 internal-auth | ✅ APPROVE(第四輪複審通過) |


---

# 第五輪審查(Sprint 1:PR #20-#24,2026-08-24)

審查人: kimi-k3 | 方法: `gh pr diff` 全文 + repo 原始碼溯源 + Node 實測(fast-querystring 重複參數、WHATWG URL 點段正規化)| 五個 PR CI 皆 5/5 綠

## PR #20 — banned 全面封鎖 + JWT typ claim

### 結論: ✅ APPROVE

| # | 嚴重度 | 位置 | 評估 |
|---|--------|------|------|
| 20-1 | ✅ | src/utils/crypto.ts | typ claim(access/refresh/id)+ verifyJwt 強制比對。**既有 token 影響評估:refresh 流程走 opaque DB token(hash 查 sessions 表),不經 JWT 驗證 — 實測 verifyRefreshToken/verifyIdToken 在 src/ 零呼叫點**。故舊 access token(無 typ)失效最壞情況 = 15 分鐘 TTL 內重新整理,opaque refresh 不受影響,**無全員登出**。影響可接受 |
| 20-2 | ✅ | user.service.ts verifyAccessToken + social-auth.service.ts | banned 雙閘:authenticate 全線(401)+ social login(403)。refresh 流程既有 banned 檢查(user.service.ts:212)未受影響 |
| 20-3 | ℹ️ | — | banned 狀態碼不一致:authenticate 路徑 401(catch 包裹)、social 路徑 403。fail-closed 方向一致,純外觀 |
| 20-4 | ℹ️ | crypto.ts | refresh/id token 的 typ 保護目前 dormant(無生產呼叫點),但正確且有測試;未來啟用 JWT refresh 驗證時自動生效 |

## PR #21 — 配額 Lua 原子化 + tier 由 DB 解析

### 結論: ✅ APPROVE(2 個非阻擋 follow-up)

| # | 嚴重度 | 位置 | 評估 |
|---|--------|------|------|
| 21-1 | ✅ | quota.service.ts atomicIncr | Lua 正確性逐行核對:GET(預設 '0')→ used>=limit 拒 → INCR → EXPIRE,單 eval 原子;tonumber 處理 nil;`result === 1` 對應 Redis integer reply;無限 tier 走 multi(不需檢查,正確)。並發測試 30→精確 20 ✅ |
| 21-2 | ✅ | quota.ts resolveUserTier | tier 由 DB 解析、過期降 free、未知值降 free(fail-closed)、自報 tier 參數保留解析但忽略(向後相容)。測試涵蓋偽報 platinum/free/過期/不存在 user ✅ |
| 21-3 | 🟡 follow-up | quota.service.ts Lua | **TTL sliding-window:每次 INCR 都重設 EXPIRE → 活躍用戶的 daily 計數永遠不歸零**(每日至少一call就永久卡住額度)。既有語義原樣搬進 Lua,非本 PR 引入,但 direction 是過度限制活躍用戶 | 建議改「僅 key 新建時設 TTL」:`if redis.call('TTL',KEYS[1]) < 0 then EXPIRE end` |
| 21-4 | 🟡 follow-up | quota.ts:57,76,93,111 | **`tier as any` ×4 — 違反 repo AGENTS.md 明文禁止 `as any`**。runtime 安全(resolveUserTier 回傳封閉集合),純型別問題 | resolveUserTier 回傳型別改標註 `Promise<Tier>` 即可移除 4 個 cast |
| 21-5 | 🟢 Low | quota.ts | userId 未驗 uuid 格式 → 非 uuid 直送 Postgres → 22P02 → 500(應為 400/404) | schema 加 `.uuid()` |

## PR #22 — 資料一致性 4 項

### 結論: ❌ REQUEST CHANGES(1 個 Medium:S1-7 密碼政策只修了一半)

| # | 嚴重度 | 位置 | 評估 |
|---|--------|------|------|
| 22-1 | ✅ | user.service.ts resolveMembershipView | **與 JWT resolveAccessTokenPayload 逐行比對:tier 邏輯(過期→free/付費 tier/trial→basic)、mcpPlan(僅 platinum 有效 + mcp 到期檢查)完全一致 ✅**;trial 期間 expiresAt 回落 trialEndsAt 兩邊一致 |
| 22-2 | ✅ | application.service.ts:63 | displayName 同步寫入(S1-5)✅;zodValidationError 中文 i18n 全路由機械替換一致(S1-11)✅ |
| 22-3 | 🟡 **Medium** | src/routes/auth.ts:8-10, 22-25 | **S1-7 密碼政策不完整:/applications 加了字母+數字 regex、apply.js 前端同步,但 `registerSchema`(/auth/register)與 `changePasswordSchema` 仍是 min(8) 裸長度** — 「aaaaaaaа」類弱密碼仍可經這兩個端點設置,政策一致性目標未達成 | 兩個 schema 補上相同 regex(4 行) |
| 22-4 | 🟢 Low | user.service.ts | 邊界分歧:membershipTier=付費但 expiresAt=null 且無 trial 時,JWT 的 membershipExpiresAt="" vs view 的 status=active/expiresAt=null。正常資料不會出現(applyPaidTier 必設到期日),僅異常資料態 |
| 22-5 | ℹ️ | 合併順序 | **PR22 的 quota.ts hunks 是對 PR21 之前的舊版寫的 — 與 PR21 直接衝突**。建議 #21 先進 main,#22 rebase 後把 zodValidationError 替換重套到新 quota.ts(oauth.ts 與 #24、user.service.ts 與 #20 亦有小幅重疊,預計可自動合併) |

## PR #23 — login redirect 尊重 + token URL 清理

### 結論: ❌ REQUEST CHANGES(1 個 Medium:open redirect 繞過 — PR15 同一 bug class)

| # | 嚴重度 | 位置 | 評估 |
|---|--------|------|------|
| 23-1 | 🟡 **Medium** | src/public/login.html:14-24 (safeRedirect) | **點段正規化繞過(PR15 Critical 15-1 的同一 bug class)**:同源分支回傳 `u.pathname + u.search + u.hash` 但無輸出端檢查 — Node 實測 `safeRedirect("/..//evil.com")` → `"//evil.com"` → `window.location.replace("//evil.com")` = 協定相對跳轉任意外部網域。影響比 PR15 低(此路徑不帶 token,純釣魚級 open redirect),但出現在登入頁(釣魚價值最高的頁面) | 輸出端加 `if (out.startsWith("//")) return null`(與 server 端 sanitizeRedirect 同規則);順便建議兩邊抽共用規則註解 |
| 23-2 | ✅ | dashboard.html | token-from-query 收 localStorage + history.replaceState 清 URL:regex 邊界逐一驗算(?token=x、?a=1&token=x、?token=x&a=1、雙 token 均正確)✅;VIP CTA 加 !expired ✅;refreshBotKey 文案修正 ✅ |
| 23-3 | 🟢 Low | dashboard.html:747 | 註解說處理 `#token=`(fragment)但程式只讀 query — 註解與行為不符(無害) |

## PR #24 — OAuth authorize 死流程修復

### 結論: ❌ REQUEST CHANGES(1 個 High:主要情境 — token 過期 — 下流程仍斷)

| # | 嚴重度 | 位置 | 評估 |
|---|--------|------|------|
| 24-1 | 🔴 **High(功能)** | src/routes/oauth.ts:42-53 + login.html:292 | **token 過期時(主要情境,access token 僅 15 分鐘)流程仍壞**:① login 成功後 `redirTarget + sep + "token=" + NEW` — 但 redirTarget 內已含舊 `?token=OLD` → URL 出現兩個 token 參數 → **實測 fast-querystring:重複 key 解析為 array** → `verifyAccessToken(array)` 拋例外 → 當未登入 → 導回 /login,authorize 永遠走不完(S1-3 死流程在半數情境依舊);② 與 PR23 合併後更糟:login auto-skip 尊重 redirect 但不附新 token → /login ↔ authorize **無限 302 迴圈** | server 端組 /login redirect 時從 request.url 剔除 token 參數;login 頁 append 前先移除舊 token 參數(用 URL API);query.token 為 array 時取最後一個或直接拒絕 |
| 24-2 | ✅ | oauth.ts:57 | /auth/login(404)→ /login 修正正確;client/redirect_uri 驗證在 auth 之前 ✅;token 無效靜默落登入 ✅ |
| 24-3 | 🟢 Low | oauth.ts:45 | access token 走 URL query → 進 server access log / 瀏覽器歷史(cross-origin Referer 因 strict-origin-when-cross-origin 不洩,已評估)。無 cookie 架構下的已知取捨 | 中長期考慮 SameSite session cookie 或 form_post |

## Sprint 1 總結

| PR | 結論 | 關鍵 |
|----|------|------|
| #20 banned + typ | ✅ **APPROVE** | typ 影響面實測可控(refresh 走 opaque DB token,無全員登出) |
| #21 配額原子化 | ✅ **APPROVE**(非阻擋 follow-up:TTL sliding、`as any` ×4 違 repo 規、uuid 驗證) |
| #22 資料一致性 | ❌ **REQUEST CHANGES** | 密碼政策漏 /auth/register + /auth/change-password;另需等 #21 先進後 rebase(quota.ts 衝突) |
| #23 login redirect | ❌ **REQUEST CHANGES** | login.html safeRedirect 未擋點段正規化 → `/..//evil.com` open redirect(PR15 同一 bug class,此處不帶 token 屬釣魚級) |
| #24 authorize 修復 | ❌ **REQUEST CHANGES** | token 過期(主要情境)下:重複 token 參數 → array → 驗證失敗 → 死流程依舊;與 #23 合併後變無限迴圈 |

**合併建議順序**: #20 → #21 →(#22 rebase 修密碼政策)→(#23 修 safeRedirect)→(#24 修 token 參數處理,需與 #23 一起驗收迴圈情境)


---

# 第六輪複審(PR #22v2 / #23v2 / #24v2 + 新審 PR #25,2026-08-25)

CI 狀態: #22 5/5 ✅、#25 5/5 ✅、#23/#24 typecheck+test 仍 pending(其餘 4 項綠)— 建議 merge 前等全綠。

## PR #22 複審(02bf76e): ✅ APPROVE

| 原發現 | 結果 |
|--------|------|
| 🟡 22-3 密碼政策漏 register/change-password | ✅ 已修:register + change-password schema 加字母/數字 regex,reset-password 手動檢查同步,四處政策一致(含 /applications + apply.js) |
| ℹ️ 22-5 quota.ts 與 PR21 衝突 | ✅ 已 rebase:resolveUserTier(Tier 型別化,#21 已移除 as any)與 zodValidationError 正確並存 |
| 附加 | migration 0021 meta 補齊(drizzle-kit 一致性)✅ |

## PR #23 複審(731b6b8): ✅ APPROVE

| 原發現 | 結果 |
|--------|------|
| 🟡 23-1 safeRedirect 點段繞過 | ✅ 已修:**兩處**(top script + getSafeRedirect)都加輸出端 `//` 檢查 + 去 hash,與 server 端 sanitizeRedirect 同規則 |
| 🔴 24-1 連動:迴圈 | ✅ auto-skip 改帶既有有效 token(`target.searchParams.set('token', token)`);登入成功跳轉改 URL API `set()`(舊 token 參數被取代而非重複) |
| 全流程推演 | token 過期情境:authorize 剔除舊 token → /login → auto-skip 帶有效 token(或重新登入帶新 token)→ authorize 單一 token 參數 → 驗證通過 → 發 code ✅ 迴圈閉合 |

## PR #24 複審(d766288): ✅ APPROVE

| 原發現 | 結果 |
|--------|------|
| 🔴 24-1 重複 token 參數 | ✅ server 端組 /login 回跳時 `searchParams.delete("token")`,與 #23 的 URL API set 配合後整鏈不會出現重複參數;附測試(回跳不含 token)✅ |
| 殘留 🟢 Low | query.token 若為 array(手動構造重複參數)會走 catch → 導登入,fail-closed 可接受 |

## PR #25 新審(infra 硬化 + rate limit + audit log): ✅ APPROVE(1 個建議修復 + 2 個 Low)

| # | 嚴重度 | 位置 | 評估 |
|---|--------|------|------|
| 25-1 | 🟡 建議修(不阻擋) | auth.ts:74 + user.service.ts:117-123 | **login 雙重計數**:route preHandler `loginRateLimit` 與 service 內 increment 用**同一 key** `login:${email}`、同 window → 每次登入計數 +2 → 實際只允許 **3 次**(文件寫 5 次/分)。fail-safe 方向(更嚴,非漏洞)但與文件不符 | 刪 service 內那段(preHandler 已涵蓋),或改用不同 prefix |
| 25-2 | ✅ | docker-compose | postgres/redis 綁 127.0.0.1 ✅、redis requirepass + app URL 帶密碼 ✅、healthcheck 同步 ✅ |
| 25-3 | ✅ | rate-limit.ts | factory 化正確;forgot 5/min、register 10/h、apply 5/h 合理;test 環境跳過一致 |
| 25-4 | ✅ | audit.service + admin.ts | ban/unban/user.update(before/after 快照)/order.confirm 強制寫入;audit-logs 查詢有 limit 上限 200;requireAdmin 涵蓋(已核對 hook);快照只含 role/tier/expiresAt,PII 最小化 ✅;audit 寫入失敗會阻斷操作(fail-closed,合理取捨) |
| 25-5 | 🟢 Low | rate-limit key | email 未正規化(trim/lowercase)就做 key — 目前因 findByEmail 也是精確比對而**碰巧**不構成繞過,但屬脆弱一致性 | key 用 `email.trim().toLowerCase()` |
| 25-6 | 🟢 Low | docker-compose | redis/postgres 仍有 repo 內預設密碼(`redispass`/`postgres`)— 綁 localhost 後風險低;production(iMac)務必用 env 覆寫 | runbook 註記 |

## 最終狀態(六輪)

| PR | 結論 |
|----|------|
| #13 / #15 / #16 / #17 / #18 | ✅ 全數 APPROVE(前五輪) |
| #20 / #21 | ✅ APPROVE |
| #22 / #23 / #24 | ✅ APPROVE(本輪複審通過;#23/#24 待 CI 最後一項轉綠再 merge) |
| #25 | ✅ APPROVE(建議順手修 25-1 雙重計數,一行) |


---

# 第七輪審查(PR #26,2026-08-25)

審查人: kimi-k3 | 方法: diff 全文 + 驅動/端點欄位溯源 | CI 5/5 綠

## PR #26 — 付款 race + 金額核對 + CYCLE_DAYS + trustProxy + 郵件 escape + Google email_verified

### 結論: ❌ REQUEST CHANGES(1 個 Medium:郵件 escape 仍是半套 — 同 PR17 的「只修摸到的地方」模式)

| # | 嚴重度 | 位置 | 評估 |
|---|--------|------|------|
| 26-1 | ✅ | payments.ts / admin.ts ×3 | **條件更新 + rowCount 語意正確**:driver 是 node-postgres(已核對 src/db/index.ts),drizzle `.update()` 無 `.returning()` 時回 pg `QueryResult` → `rowCount` 可靠。三處(confirm / newebpay-notify / mock-complete)都是「條件更新為唯一閘門,前置 status 檢查僅 UX」的正確模式;notify 的 rowCount!==1 靜默回 OK(閘道器重試需要)✅;confirm/mock 略過時不寫 audit log(無轉移無審計)✅;race 測試精確斷言 1 次轉移 + 到期日 ≈30 天(非 150)✅ |
| 26-2 | ✅ | payments.ts:135-140 | **金額核對不可繞過**:TradeSha 簽章驗證在解密前(既有),Amt 經 `Number()` 後與 DB `order.amount`(integer)嚴格比對;Amt 缺失 → NaN !== amount → 400 fail-closed ✅。"5e2"/"0x1F4" 型別強制轉換在簽章保護下非攻擊面(篡改 TradeInfo 需 HashKey) |
| 26-3 | ✅ | payment.service.ts:22 + 三處呼叫 | CYCLE_DAYS = {monthly:30, yearly:365},修掉 yearly notify 只給 30 天的 bug;applyPaidTier 內部同源(line 187)無雙標 ✅ |
| 26-4 | ✅ | app.ts:33-35 | **trustProxy 預設關閉安全**:無代理時 XFF 不可信 ✅;開啟時用 `1`(只信第一跳)而非 `true`(信整串 XFF)— 正確選擇 ✅ |
| 26-5 | 🟡 **Medium** | email.service.ts | **escape 不完整(審查重點「完整性」未達)**:escapeHtml 本身正確(&<>"')✅,申請通知信 4 欄位 ✅、approved 信 name ✅、rejected 信 reason ✅ — **但**:① **rejected 信 line 215 `${applicantName}` 未 escape**(同函數內,reason 逃了 name 沒逃);② **renewal 信 line 255 `${recipient}`(=user.name)未 escape**;③ **VIP 開通信 `${recipient}`/`${label}`/`${inviteLink}` 區未 escape**。name 來自公開註冊(max 100、無 HTML 過濾)— 可讓官方網域寄出含注入 HTML 的郵件(釣魚素材)。影響多為寄給本人,故 Medium 而非 High | 三個模板的 recipient/label/applicantName 補 escapeHtml(text part 不需要) |
| 26-6 | 🟢 Low | social-auth.service.ts:124 | Google 檢查兩路徑寬嚴不一:oauth-login 走 v3 userinfo 用 `email_verified !== true`(嚴格 fail-closed)✅;social-auth 走 **v2** userinfo 用 `verified_email === false`(僅明確 false 才拒,欄位缺席會放行 = fail-open)。v2 在 email scope 下穩定回 verified_email,實務可用,但建議對齊嚴格式 `!== true` | 一行改嚴 |

### 結論補充
金流面(race/金額/天數/trustProxy)全部紮實,可直接保留;唯郵件 escape 需補三個模板(rejected 的 applicantName、renewal、VIP)再進。


---

## 第七輪複審(PR #26 commit 0a9b0b3,2026-08-25)

### 結論: ✅ APPROVE

| 原發現 | 結果 | 驗證 |
|--------|------|------|
| 🟡 26-5 郵件 escape 半套 | ✅ 已修 | rejected applicantName、renewal recipient/label/expiryDate、VIP 開通 label/platformLabel/recipient、VIP 關閉 recipient/label 全數 escapeHtml;全檔複掃確認 html 模板剩餘未 escape 僅 env.BASE_URL(伺服器設定)✅;text 純文字段不需 escape ✅;inviteLink 為 Telegram server 端產生(非用戶可控)✅ |
| 🟢 26-6 social-auth fail-open | ✅ 已修 | `verified_email !== true` 改嚴格 fail-closed,與 oauth-login(v3)一致 |

CI 5/5 綠。PR #26 最終 APPROVE。

### 累計審查狀態(七輪)
#13/#15/#16/#17/#18/#20/#21/#22/#23/#24/#25/#26 — 12 個安全/品質 PR 全數 APPROVE。


---

# 第八輪審查(PR #28 / #29,2026-08-25)

CI: #28 5/5 ✅、#29 5/5 ✅(複查時已全部轉綠)

## PR #28 — per-IP 登入限制 + /bind 限內部 key

### 結論: ✅ APPROVE

| # | 嚴重度 | 位置 | 評估 |
|---|--------|------|------|
| 28-1 | ✅ | rate-limit.ts makeIpRateLimit | **per-IP key 不可偽造**:trustProxy 預設 false(PR#26)→ request.ip = socket IP,X-Forwarded-For 被忽略 ✅;開 TRUST_PROXY=true 時 trustProxy=1 只信第一跳,依然正確。email+IP 雙維度互補(per-email 擋單帳號暴力,per-IP 擋分散 email) |
| 28-2 | ✅ | platforms.ts:59 | /bind 加 requireInternalKey。**既有流程不中斷(已核對呼叫方)**:admin UI 用 /admin/platforms/*(grep 確認無 /platforms/bind 呼叫);公眾綁定走 bind-token → /platforms/internal/bind-token/redeem;bot 同理。route 仍保留 authenticate 雙閘 ✅;測試覆蓋無 key 403 / 有 key 200 ✅ |
| 28-3 | ✅(附帶確認) | user.service.ts:155-158 | **PR#25 follow-up 25-1 已修**:service 內 login 雙重計數已移除,註解標明由 route preHandler 統一 — 5 次/60s 恢復文件語意 |
| 28-4 | 🟢 Low | bind-token.service.ts:10 | 註解仍寫「打 POST /api/v1/platforms/bind」— 文件漂移(實際應走 internal redeem),cosmetic |
| 28-5 | ℹ️ 部署注意 | — | 若部署在代理後但**忘設 TRUST_PROXY=true**,request.ip 全是代理 IP → 30/min 變全域共享 → 可用性 DoS。runbook 應與 PR#26 的 TRUST_PROXY 一併紀錄 |

## PR #29 — OAuth PKCE(RFC 7636)

### 結論: ✅ APPROVE

| # | 嚴重度 | 位置 | 評估 |
|---|--------|------|------|
| 29-1 | ✅ | oauth.service.ts:116-128 | **驗證邏輯正確**:有 challenge 必驗 verifier(缺 → INVALID_GRANT);S256 = base64url(SHA-256) 無 padding ✅;plain 直比 ✅。**測試用 RFC 7636 Appendix B 官方 test vector**(dBjftJeZ4CVP…/E9Melhoa2Owv…)— 對 canonical 答案驗算,最有力的正確性證明 ✅ |
| 29-2 | ✅ | 檢查順序 | used → expiry → redirectUri → clientId → PKCE → markAsUsed:**verifier 失敗不燒 code**(不會被錯誤 verifier DoS 掉合法 client 的授權碼)✅ |
| 29-3 | ✅ | oauth.ts schema | challenge/verifier 長度 43-128 皆 zod 強制(RFC 7636 §4.1/§4.2 合規)✅;method enum S256/plain ✅ |
| 29-4 | ℹ️ | oauth.service.ts:120 | RFC 7636 §4.3 規定 method 省略時預設 **plain**;此實作 authorize 端 zod `.default("S256")` 會把省略存成 S256 — **比 RFC 嚴格**(安全方向),且 client 皆 first-party,可接受。紀錄為有意偏離 |
| 29-5 | 🟢 Low | oauth.service.ts:125 | challenge 比對用 `!==` 非常數時間 — verifier 43-128 字元高熵線上攻擊不可行,實務風險可忽略 |
| 29-6 | ℹ️ | — | PKCE 目前 optional(client 不帶 challenge 則不驗)— 因 token endpoint 仍要求 client_secret(confidential client),PKCE 屬 defense-in-depth。未來若開放 public client 應改強制 |

## 總結
#28 ✅ / #29 ✅ — per-IP key 在預設配置下不可偽造、/bind 收緊無既有流程斷裂、PKCE 實作與 RFC test vector 對齊。


---

# 第九輪審查(PR #32,2026-08-25)

CI: 4/5 綠(typecheck+test+build+smoke pending,其餘全綠)— 建議轉綠後 merge。

## PR #32 — client seed 解析修正 + formbody 註冊

### 結論: ✅ APPROVE(待 CI 最後一項轉綠)

| # | 嚴重度 | 位置 | 評估 |
|---|--------|------|------|
| 32-1 | ✅ | db/seed.ts:174-181 | **indexOf 切割正確**:第一個 `:` 切 clientId、第二個切 secret、剩餘按 `,` 切 URI — redirect URI 含 `http://` 不再被切碎 ✅;缺冒號 → 空值 → 被既有 `if` 守衛跳過(fail-safe)✅。**格式限制(資訊)**:clientSecret 本身不可含 `:`、URI 不可含 `,` — 已在註解載明格式,可接受 |
| 32-2 | ✅ | app.ts:79-81 | formbody 註冊修復 token endpoint 415(RFC 6749 要求 form-encoded)✅;全域 content-type parser 風險評估:zod 驗證仍在各 route 把關;Fastify bodyLimit(預設 1MB)適用;**正面副作用:NewebPay notify 本來就是 form-encoded,此註冊同時修正其解析路徑**。production 實測 PKCE 全流程 200 佐證 |
| 32-3 | 🟢 Low | tests/ | /oauth/token 無 form-encoded 整合測試(僅 production 人工驗證)— 建議補一條 content-type: application/x-www-form-urlencoded 的 token 換發測試,防未來回歸 |



---

# 第十輪審查(PR #34 Sprint 3 三合一,2026-08-25)

CI 5/5 綠。審查重點逐項驗證:

## PR #34 — GRPC_ALLOW_INSECURE + refresh httpOnly cookie + CSP nonce

### 結論: ✅ APPROVE(3 個非阻擋 follow-up)

| # | 嚴重度 | 位置 | 評估 |
|---|--------|------|------|
| 34-1 | ✅ | auth.ts setRefreshCookie | **Set-Cookie 屬性正確**:HttpOnly ✅ / Secure(production)✅ / **SameSite=Strict** ✅(連帶使 /refresh、/logout 的 cookie 路徑免疫 CSRF — 跨站請求不帶 cookie)/ path=/ ✅ / maxAge 24h 與新 TTL 一致 ✅。login/social/OAuth callback 三入口皆設;login/social body 不再回 refreshToken ✅;登出清 cookie+刪 session、無 token 冪等回成功 ✅ |
| 34-2 | ✅ | auth.ts /refresh | cookie 優先 + body 相容(測試/第三方 client)— 過渡合理;cookie 路徑有 SameSite=Strict 保護,body 路徑本質同舊行為。測試覆蓋:cookie refresh 200、body 無 refreshToken、banned 經 cookie refresh 被拒 ✅ |
| 34-3 | ✅ | app.ts CSP | **nonce 注入涵蓋全部 6 個具名頁面路由**(/apply /login /apply-success /dashboard /reset-password /checkout /admin ×2,逐一核對);script-src 移除 unsafe-inline、per-request 16B base64url nonce ✅;mock OAuth form 無 script 不受影響 ✅;script-src-attr 保留 unsafe-inline 有註解與 Sprint 4 計畫(admin 大量 inline onclick)— 有 escapeHtml 兜底,可接受的階段性取捨 |
| 34-4 | ✅ | grpc/server.ts | GRPC_ALLOW_INSECURE 預設 fail-closed(production 無 TLS 仍 throw);內網情境合理 — **且與 PR#18 形成連鎖強制:production 未設 INTERNAL_API_KEY 時所有 RPC 一律拒絕**,insecure + 無 key 的裸奔組合不存在 ✅ |
| 34-5 | 🟡 follow-up | oauth-login.ts:114,172 + oauth.service.ts:148 | **session TTL 不一致**:login/refresh 改 24h,但 OAuth callback 與 OIDC token 換發的 session 仍 7 天。cookie 24h 先到期所以 oauth-login 路徑 fail-safe;但 OIDC client 的 refresh_token 走 body(無 cookie)→ 仍享 7 天,與「TTL 7d→24h」目標不一致 | 三處 session 建立統一用 REFRESH_TOKEN_TTL_MS |
| 34-6 | 🟢 Low | app.ts fastifyStatic | /public/*.html 靜態直連不經 nonce 注入 → 該路徑的 inline script 會被新 CSP 擋(頁面壞,非安全洞)。已 grep 確認 repo 內無連結指 /public/*.html,具名路由是正常入口 | 可考慮 static 只 serve css/js/assets,html 一律走具名路由 |
| 34-7 | 🟢 Low | grpc/server.ts | GRPC_ALLOW_INSECURE 無 bind-address 檢查(例如限制 127.0.0.1/Tailscale 介面)— 目前靠部署紀律 | runbook 註記 gRPC 50058 不對公網暴露 |
