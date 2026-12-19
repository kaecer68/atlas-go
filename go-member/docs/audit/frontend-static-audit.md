# go-member — 前端靜態 UI/UX 審計報告

> **審計日期**: 2026-08-24  
> **審計員**: MiniMax-M3(精準範圍式審計任務)  
> **審計範圍**: 唯讀 — 8 個白名單檔案  
> **審計類型**: 靜態(無執行期驗證)

---

## 0. 執行摘要

對 8 個前端檔案(7 個使用者頁面 + 1 個 admin 後台)進行 9 維度靜態審計後發現:

- **P0 級問題**: **5 條**(3 條安全/流程中斷,2 條文案矛盾)
- **P1 級問題**: **10 條**(功能 placeholder、class bug、validation gap)
- **P2 級問題**: **13 條**(一致性、a11y、SSOT 風險、cosmetic)

### 關鍵提醒
1. **2026-08-24 commit 151a5e2 已修的項目**(本次不重複報告):
   - login 頂部 CTA 移除誤導左箭頭、改文案 ✅
   - login 底部 CTA 文案對齊 ✅
   - apply 頁加返回登入 + 流程語境 ✅

2. **審計範圍未涵蓋**(需執行期驗證):
   - 後端 API 真實回應格式
   - OAuth callback 完整流程
   - CSS 在不同瀏覽器/裝置的實際渲染
   - Webhook、tier 升降級時序

---

## 1. 使用者流程完整性 (流程斷點圖)

```
                  ┌─────────────────┐
                  │  /apply 申請頁  │  ← 新用戶入口
                  └────────┬────────┘
                           │ (POST /api/v1/applications)
                           ▼
                  ┌─────────────────┐
                  │ apply 成功卡片  │  ← 立即啟用(預設白名單)
                  │ 「立即登入」CTA │
                  └────────┬────────┘
                           │ /login
                           ▼
                  ┌─────────────────┐
                  │  /login 登入頁  │  ← 已登入 token 會自動跳 /dashboard
                  └────────┬────────┘
                           │ (POST /api/v1/auth/login)
                           ▼
                  ┌─────────────────┐
                  │  /dashboard     │
                  │ Tab 1: 控制台   │ ← 預設 tab
                  │ Tab 2: 會員權益 │
                  │ Tab 3: 升級VIP  │
                  │ Tab 4: 私人AI  │
                  │ Link: 台股觀測  │(外部)
                  └────────┬────────┘
                           │ 「升級」按鈕 → /checkout?tier=...
                           ▼
                  ┌─────────────────┐
                  │  /checkout      │
                  │ - 訂單摘要      │
                  │ - MCP 分級(僅platinum)
                  │ - 付款方式      │
                  │ - 收款指引      │
                  │ - 客服 Discord  │
                  └────────┬────────┘
                           │ 「✓ 我已完成匯款」
                           ▼
                  ┌─────────────────┐
                  │ 訂單已建立      │(success-card)
                  │ 「返回會員中心」│
                  └─────────────────┘

   旁支:apply-success.html(OAuth 落地)
         顯示 access token + curl 範例
         ← 但 dashboard 沒有從這頁導回來的入口(只有 login/apply 才用)
```

### 流程問題摘要
- ⚠️ login → checkout SSO 跨服務跳轉會被 auto-redirect 攔截(P0)
- ⚠️ VIP 升級後 dashboard 的「已開通」訊息沒有真實連結(P1 placeholder)
- ⚠️ apply 流程的 OAuth 按鈕與 email/password 表單重疊(P1)

---

## 2. P0 級發現 (Critical — 必修)

### P0-1 — Admin 後台登入表單硬編碼生產憑證
- **檔案**: `src/admin/index.html:215, 220`
- **證據**:
  ```html
  <input type="text" id="loginEmail" placeholder="admin" value="admin@goluck.local" required>
  ...
  <input type="password" id="loginPassword" placeholder="輸入密碼" value="AdminPass!2026" required>
  ```
- **問題**: 登入表單 `value` 屬性直接寫死管理員帳號密碼(且未標註 DEV-ONLY 註解)
- **使用者影響**: 任何可訪問 `/admin` 的使用者都看到正確的登入提示,大幅降低入侵難度;若部署到生產會直接暴露
- **修法**:
  1. 立即移除兩個 `value` 屬性,或加 `<!-- DEV-ONLY -->` 註解 + 環境變數控制
  2. 強制 admin 帳號密碼首次登入後立即改密碼
  3. 加上 admin 登入失敗鎖定(IP rate-limit,跟會員登入同機制)

### P0-2 — login.html 自動跳轉忽略 ?redirect= 參數
- **檔案**: `src/public/login.html:14-32`
- **證據**:
  ```js
  // 已登入用戶跳過登入頁
  (function() {
    ...
    if (payload.exp && payload.exp * 1000 > Date.now()) {
      window.location.replace('/dashboard');  // ← 寫死
      return;
    }
    ...
  })();
  // 後面 line 141 才定義 getSafeRedirect() — 這裡沒用
  ```
- **問題**: 已登入用戶訪問 `/login?redirect=/checkout?tier=platinum&cycle=yearly` 會被自動送往 `/dashboard`,而不是 `?redirect=` 指定的目的地
- **使用者影響**: Track A SSO handoff 流程中斷 — atlas 端把用戶導到 `go-member/login?redirect=...`,用戶若有有效 token 直接到 dashboard,而非 atlas 預期的 checkout/profile;直接破壞跨服務導流
- **修法**: 把 `window.location.replace('/dashboard')` 改為 `window.location.replace(getSafeRedirect() || '/dashboard')`,並把 `getSafeRedirect()` 函式宣告提前

### P0-3 — login CTA 文案 vs apply 成功訊息直接矛盾
- **檔案**:
  - `src/public/login.html:118`: `申請帳號(審核後取得 atlas-mcp 接入)`
  - `src/public/apply.html:211`: `您的帳號已立即啟用,現在就可以登入使用`
  - `src/public/apply.html:200` 註解: `預設白名單流程,立即可用`
- **問題**: login 頁承諾「審核後」取得 atlas-mcp,但 apply 頁實際是「立即啟用」(apply.js 註解也確認預設白名單)
- **使用者影響**: 申請用戶以為要等審核,實際秒開 — 這是好的 UX 但**文案不一致造成資訊誤導**;若未來改回審核流程,login 文案需要同步更新
- **修法**: 二選一
  - A. login 文案改為 `申請帳號(立即取得 atlas-mcp 接入)` — 對齊實際流程
  - B. apply 成功訊息改為 `您的帳號申請已送出,審核通過後將 email 通知您啟用` — 對齊 login 承諾
- **建議**: 採 A(已 commit 151a5e2 是「審核後」文案,若實際是 instant,需同步修)

### P0-4 — checkout 載入失敗直接 alert + 強制跳 dashboard
- **檔案**: `src/public/checkout.html:419-424`
- **證據**:
  ```js
  } catch (e) {
    console.error(e);
    alert("載入失敗:" + e.message);
    location.href = "/dashboard";
    return;
  }
  ```
- **問題**: 任何載入錯誤(網路瞬斷、後端 5xx、API schema 變更)都會把用戶踢回 dashboard,**用戶的 tier 與 cycle 選擇全部遺失**,且用 `alert()` 顯示錯誤(突兀)
- **使用者影響**: 用戶從 dashboard 按「升級」到 checkout,網路不穩 → 直接被丟回 dashboard,要重新選 tier 才能再來一次;若錯誤是持續性,使用者會以為按鈕壞了
- **修法**:
  1. 把 `alert()` 換成頁面內的錯誤橫幅(跟 login.html 的 formAlert 風格一致)
  2. 不要立即跳轉,改顯示「重新載入」按鈕讓用戶主動選擇
  3. 把 tier/cycle 寫進 URL hash 或 sessionStorage,即使跳走也保留選擇

### P0-5 — admin HTML 直接在原始碼暴露 admin 帳密
- **檔案**: `src/admin/index.html:215-220`(同 P0-1)
- **補充**: 此 HTML 沒有任何「dev-only」標記或環境判斷�輯,意味著只要這份檔案被打包到 production,所有 admin credentials 都是公開的
- **使用者影響**: 若 `AdminPass!2026` 是真實生產密碼,任何 GitHub clone / view-source 都能看到
- **修法**: 同 P0-1;外加 audit git log 確認這些 credentials 是否曾被 commit(若是,需立刻 rotate + 從 history 清除)

---

## 3. P1 級發現 (Important — 應修)

### P1-1 — admin platformBindings 分頁按鈕用了不存在的 CSS class
- **檔案**: `src/admin/index.html:69, 71`
- **證據**:
  ```html
  <button class="btn-page" ${p.page <= 1 ? 'disabled' : ''} onclick="...">上一頁</button>
  ...
  <button class="btn-page" ${p.page >= p.totalPages ? 'disabled' : ''} onclick="...">下一頁</button>
  ```
  admin CSS(line 226-246)只定義 `.page-btn`,**沒有 `.btn-page`**
- **問題**: 平台綁定頁的分頁按鈕會以瀏覽器預設樣式顯示,跟其他頁面的「上一頁/下一頁」按鈕風格不一致;且 disabled 狀態的 opacity、active 狀態的 highlight 都不會生效
- **使用者影響**: 操作員看到不一致的 UI,但功能仍可運作(JS 仍會根據 disabled 屬性 block);視覺割裂感重
- **修法**: 把兩處 `class="btn-page"` 改為 `class="page-btn"`

### P1-2 — apply 密碼提示 vs 實際驗證不一致
- **檔案**:
  - `src/public/apply.html:65`: `<span>(至少 8 字元,含字母與數字)</span>`
  - `src/public/apply.js:138-139`: `if (password.length < 8) { showError("password", "密碼至少 8 個字元"); }`
- **問題**: HTML 提示「含字母與數字」,但 JS 只檢查長度,沒檢查內容;若後端真的強制要求字母+數字,使用者看到密碼規則卻不知道為何被拒
- **使用者影響**: 申請者設了「12345678」(8 個純數字)過了前端,後端卻擋下,錯誤訊息可能是英文 `Password must contain letters and digits`,造成中英文混雜的錯誤體驗
- **修法**: 在 apply.js 加上內容驗證:
  ```js
  else if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) {
    showError("password", "密碼需含字母與數字"); valid = false;
  }
  ```

### P1-3 — dashboard confirm() 對終端用戶顯示內部備註
- **檔案**: `src/public/dashboard.html:172-174`
- **證據**:
  ```js
  function refreshBotKey() {
    if (confirm("重新整理 atlas-mcp token?(目前會 refresh access token;正式版會呼叫 atlas-mcp key rotate API)")) {
      refreshAccessToken();
    }
  }
  ```
- **問題**: 「目前會 refresh access token;正式版會呼叫 atlas-mcp key rotate API」是給工程師看的 TODO,卻出現在使用者面前
- **使用者影響**: 尊榮會員看到「正式版」字樣會懷疑系統還沒完工,降低信任感
- **修法**: 把內部備註從 confirm 移除,改成簡潔訊息如「重新整理 atlas-mcp token?目前 access token 將被取代,舊 token 將失效。」

### P1-4 — dashboard 把 access token 當 atlas-mcp token 顯示
- **檔案**: `src/public/dashboard.html:126-127`
- **證據**:
  ```js
  // atlas-mcp token(目前用 access token 顯示;正式會呼叫 atlas-mcp key API)
  document.getElementById("botKeyBox").value = token || "(無 token)";
  ```
- **問題**: 對尊榮會員顯示「atlas-mcp API Token」,實際內容是登入用的 access JWT — 兩者用途與權限範圍不同;若會員拿這個 token 去設定 Claude Desktop,可能因為 token 30 分鐘後過期就斷線,還以為是系統壞了
- **使用者影響**: 整合設定會失敗,客服會收到「atlas-mcp token 不能用」ticket
- **修法**:
  1. 短期:把 `<label>` 改成「Access Token(暫用,正式 atlas-mcp token 即將上線)」
  2. 長期:呼叫 atlas-mcp key API 拿真正的 long-lived API key

### P1-5 — VIP CTA 對「已開通」用戶顯示 alert placeholder
- **檔案**: `src/public/dashboard.html:88-91`
- **證據**:
  ```js
  const vipEligible = tierNow === "pro" || tierNow === "platinum";
  document.getElementById("vipCtaConsole").innerHTML = vipEligible
    ? '<div class="glass-panel p-5 text-center"><p class="text-sm text-muted-foreground mb-3">您的 VIP 聊天室已建立,連結將透過 Email + Discord / Telegram 通知</p><button class="btn-ghost-gold rounded-xl px-5 py-2 text-sm" onclick="alert('聊天室連結通知預留')">查看通知</button></div>'
    ```
- **問題**: 已開通用戶按「查看通知」只會跳出 alert 文字 `聊天室連結通知預留`
- **使用者影響**: pro/platinum 用戶以為按下去能看到 VIP room 連結,結果只是彈個文字
- **修法**: 短期 disable 按鈕或改成「通知功能即將上線」說明;長期串接 vip-room service 顯示實際連結

### P1-6 — VIP 資格判斷未排除過期用戶
- **檔案**: `src/public/dashboard.html:88`
- **證據**:
  ```js
  const vipEligible = tierNow === "pro" || tierNow === "platinum";
  ```
  沒有檢查 `m.status === "expired"`(雖然 line 8 有 `const expired = m.status === "expired";`,但後續沒用到)
- **問題**: 過期的 platinum 用戶(訂閱到期但 tier 欄位可能仍是 platinum 直到下次升降級)會看到「已開通」訊息
- **使用者影響**: 過期用戶以為自己還有 VIP,實際上 VIP 房已撤銷
- **修法**: `const vipEligible = !expired && (tierNow === "pro" || tierNow === "platinum");`

### P1-7 — dashboard 連結到不存在的 docs 頁面
- **檔案**:
  - `src/public/dashboard.html:399`: `<a href="/docs/consulting-service">機器人諮詢服務說明</a>`
  - `src/public/dashboard.html:73`: `<a href="/docs/vip-room">VIP 聊天室使用規範</a>`
- **問題**: repo 無對應路由(只有 `src/routes/vip-room-internal.ts` 是 API 而非 HTML),點擊會 404
- **使用者影響**: 從儀表板點連結想了解細節,看到 404;對新用戶特別挫折
- **修法**:
  1. 在 `src/public/` 建立 `docs/consulting-service.html` 與 `docs/vip-room.html`
  2. 或暫時把連結改為 inline `<details>` 展開內容
  3. 或連結到 `https://atlas.goluck.uk/...` 對應頁面

### P1-8 — admin 訂單表格無分頁
- **檔案**: `src/admin/index.html:386-405`
- **證據**:
  ```html
  <div class="data-table-container">
    <table class="data-table" id="ordersTable">
      <thead>...</thead>
      <tbody id="ordersTableBody"></tbody>
    </table>
    <!-- ← 沒有對應的 pagination div -->
  </div>
  ```
- **問題**: orders 表格只有狀態篩選,沒有分頁;訂單量大時(>100 筆)整頁會卡頓
- **使用者影響**: 管理員開訂單頁要等很久;且只看到最新 100~200 筆,舊單無法快速定位
- **修法**: 仿照 `usersPagination` 的實作,加上 `#ordersPagination` div + `loadOrders(page)` 分頁邏輯

### P1-9 — apply 頁 OAuth 按鈕與 email/password 表單重疊
- **檔案**: `src/public/apply.html:143-184`
- **證據**:
  ```html
  <!-- 第三方登入(Google / LINE)— 規劃中,敬請期待 -->  <!-- ← 誤導註解,實際按鈕已存在 -->
  <!-- OAuth 第三方登入(可選) -->
  <div class="pt-2 space-y-3">
    <div class="relative">...或使用第三方帳號</div>
    <div class="grid grid-cols-2 gap-3">
      <a href="/api/v1/auth/oauth/google?redirect=/apply">Google 登入</a>
      <a href="/api/v1/auth/oauth/line?redirect=/apply">LINE 登入</a>
    </div>
    <div class="relative">...或填表申請</div>
    <button type="submit" id="submitBtn">提交申請</button>
  ```
- **問題**: 用戶已經在填 email/password 表單,OAuth 按鈕又在下方引誘點擊;若點了 Google OAuth,OAuth 流程完成後 redirect 回 `/apply`,但用戶原本填的內容都沒保留(沒有存草稿);另外 line 143 的 dead comment 顯示這個區塊本來標記為「規劃中」但實際上線了
- **使用者影響**: 點 OAuth → 流程 → 回來發現表單空白,懷疑系統出問題
- **修法**:
  1. 移除 OAuth 按鈕(若流程尚未整合完整)— 對齊 line 143 註解的「規劃中」語意
  2. 或整合 OAuth(用戶點 OAuth 就不需要再填表單) — 在 OAuth callback 拿到基本資料後直接建立帳號
  3. 同時移除 dead comment(line 143)與真實按鈕的混淆

### P1-10 — checkout 暴露未啟用功能的 alert
- **檔案**: `src/public/checkout.html:480-486`
- **證據**:
  ```js
  if (data.mode === "newebpay") {
    alert("NewebPay 自動跳轉尚未啟用,請改用人工對帳方式");
    $("btnConfirm").disabled = false;
    $("btnConfirm").textContent = "✓ 我已完成匯款,等待管理員確認";
    return;
  }
  ```
- **問題**: 程式碼保留 NewebPay 金流邏輯,但 alert 直接告訴用戶「尚未啟用」;若 NewebPay 部分上線,這個 alert 會誤導已完成付款的用戶,以為自己按錯按鈕
- **使用者影響**: 用戶付款成功後看到此 alert 會以為失敗,重複操作
- **修法**: 用 inline message 取代 alert;若 NewebPay 短期不會上線,直接刪掉 dead branch

---

## 4. P2 級發現 (Minor — 可後續修)

### P2-1 — dashboard 社群卡「詳見更多 → 會員權益」連結到當前頁
- **檔案**: `src/public/dashboard.html:283, 296, 309`
- **證據**: 三個社群卡(Discord/Telegram/LINE)的「詳見更多 → 會員權益」CTA 都連到 `href="/dashboard"`
- **問題**: 用戶已在 `/dashboard`,點了只會重新整理頁面
- **修法**: 改為 `href="#membership"`(切到會員權益 tab)

### P2-2 — dashboard tab nav 混用 `<button>` 與 `<a>`
- **檔案**: `src/public/dashboard.html:326-330`
- **證據**: 4 個 tab 用 `<button class="dashboard-tab" data-tab="...">`,「台股觀測」用 `<a class="dashboard-tab" href="...">`
- **問題**: 螢幕閱讀器對 button 與 link 的廣播不同;混合會讓使用者難以預期行為
- **修法**: 把「台股觀測」改為 `<button>` 並用 JS 處理 window.location 跳轉;或保持 `<a>` 但加上 `role="link"` 強化語意

### P2-3 — admin 會員表格操作按鈕用 inline style 而非 .btn-action class
- **檔案**: `src/admin/index.html:466-468`
- **證據**:
  ```html
  <button class="btn-view" style="background: rgba(74, 124, 111, 0.15); ...">查看</button>
  <button class="btn-edit" style="background: rgba(201, 168, 76, 0.15); ...">編輯</button>
  <button class="btn-delete" style="background: rgba(181, 66, 58, 0.15); ...">刪除</button>
  ```
  CSS 已有 `.btn-action .btn-primary/.btn-danger`(line 708-735),但這些按鈕只用 `class="btn-view/btn-edit/btn-delete"` + inline style
- **問題**: 樣式跟其他表格(如平台綁定、訂單)不一致;日後改主題色要改 3 處 inline style
- **修法**: 改用 `class="btn-action btn-primary"`(查看/編輯)與 `class="btn-action btn-danger"`(刪除)

### P2-4 — admin 會員篩選缺少「驗證狀態」filter
- **檔案**: `src/admin/index.html:339-350, 460-464`
- **證據**: filter row 有 role + tier 篩選,但表格有「驗證狀態」欄(column 5)卻沒對應 filter
- **問題**: 管理員要快速找「未驗證」用戶做催驗證,只能肉眼掃描
- **修法**: 加 `<select id="verifiedFilter"><option value="">所有驗證狀態</option><option value="true">已驗證</option><option value="false">未驗證</option></select>`

### P2-5 — checkout 定價 SSOT 重複
- **檔案**: `src/public/checkout.html:316-322`
- **證據**:
  ```js
  const TIER_PRICE = { free: 0, basic: 300, pro: 600, platinum: 1200 };
  const MCP_ADDON_PRICE = { none: 0, basic: 0, advanced: 1800, premium: 3300 };
  const YEARLY_MULTIPLIER = 10;
  ```
  註解說「與後端 TIER_PRICE / MCP_ADDON_PRICE 一致」
- **問題**: 後端若調價忘記同步前端,使用者看到的價格會跟實際收費不符
- **修法**: 用 `/api/v1/payments/pricing` 之類的 API 拿定價;前端只做顯示與格式化

### P2-6 — apply.html 連續兩個相同註解
- **檔案**: `src/public/apply.html:39-40`
- **證據**:
  ```html
  <!-- 申請表單 -->
        <!-- 申請表單 -->
  ```
- **問題**: 純 cosmetic,但會讓 grep 結果出現重複噪音
- **修法**: 刪除其中一個

### P2-7 — login 預填 email 對共用電腦是隱私風險
- **檔案**: `src/public/login.html:128-135`
- **證據**:
  ```js
  try {
    const savedEmail = localStorage.getItem("go_member_email");
    if (savedEmail) {
      document.getElementById("email").value = savedEmail;
      localStorage.removeItem("go_member_email");
    }
  } catch (e) {}
  ```
- **問題**: 申請者在公用電腦申請後,下一位使用者開 login 會看到前一位的 email(雖然會被移除,但移除前已顯示在 DOM)
- **修法**: sessionStorage 替代 localStorage(關閉分頁就清);或在儲存時提示「此裝置將記住您的 email,公共電腦請取消勾選」

### P2-8 — dashboard logout link 用 `href="#"`
- **檔案**: `src/public/dashboard.html:335`
- **證據**: `<a href="#" id="logoutLink" title="登出">登出</a>`
- **問題**: 對螢幕閱讀器/鍵盤使用者,`href="#"` 表示「跳到頁首」,不是登出;語意錯亂
- **修法**: 改為 `<button id="logoutLink" class="dashboard-tab">登出</button>`,或在 `<a>` 加 `role="button"` + `aria-label="登出"`

### P2-9 — dashboard 載入中缺乏 `aria-busy`
- **檔案**: `src/public/dashboard.html:332`
- **證據**: `<span id="navUserLabel">載入中…</span>`
- **問題**: 螢幕閱讀器不知道這是暫態
- **修法**: 加 `aria-busy="true"`(完成後 false)

### P2-10 — checkout 用 parentElement.parentElement 操作 DOM
- **檔案**: `src/public/checkout.html:488`
- **證據**: `$("orderTier").parentElement.parentElement.classList.add("hidden");`
- **問題**: 脆弱的 DOM traversal — 若 orderTier 結構改變,這行會選錯元素
- **修法**: 給訂單摘要容器加 `id="orderSummaryContainer"`,直接操作該 ID

### P2-11 — dashboard announce row「了解諮詢額度」按鈕多餘
- **檔案**: `src/public/dashboard.html:364`
- **證據**: `<button class="btn-ghost-gold ..." onclick="switchTab('console')">了解諮詢額度</button>`
- **問題**: 此按鈕在 console tab 內,點下去切換到 console tab = 切到目前所在 tab,無操作意義
- **修法**: 改為切到 membership tab(`switchTab('membership')`)讓使用者看額度詳情;或直接移除按鈕

### P2-12 — dashboard Math.ceil trial 天數邊界
- **檔案**: `src/public/dashboard.html:412`
- **證據**: `Math.ceil((new Date(trialEndsAt) - new Date()) / 86400000)`
- **問題**: 剩 30 分鐘時會顯示「剩 1 天」,誤導
- **修法**: < 1 天顯示「剩 X 小時」;> 1 天才顯示天數

### P2-13 — checkout 三處 `alert()` 使用突兀
- **檔案**: `src/public/checkout.html:421, 482, 505`
- **證據**: `alert("載入失敗:" + e.message)`, `alert("NewebPay 自動跳轉尚未啟用...")`, `alert(e.message)`
- **問題**: 用 `alert()` 而非頁面內錯誤訊息,風格突兀,跟 login/apply 的 inline `formAlert` 不一致
- **修法**: 統一改用頁面內 toast/banner 機制(可重用 login 的 formAlert 模式)

---

## 5. 優點清單 (做得好的地方)

| # | 項目 | 位置 |
|---|------|------|
| 1 | 密碼強度即時計算 + 視覺化強度條 | `apply.js:27-67` + `input.css:238-261` |
| 2 | 表單欄位即時驗證(blur/input 事件) | `apply.js:99-120` |
| 3 | 完整 aria-describedby + aria-live | `apply.html:56, 76, 100, 201` |
| 4 | focus-visible 焦點環 + 鍵盤可達性 | `input.css:284-287` |
| 5 | submit 按鈕鎖定 + spinner + 文字切換(防重複送出) | `apply.js:149-152` + `login.html:193-195` |
| 6 | OAuth callback 帶 redirect 參數(atlas SSO handoff) | `login.html:140-159, 228-232` |
| 7 | brand logo 從 API 動態載入 + fallback | 4 個頁面都有 `<script>` block |
| 8 | dashboard 區分 admin/用戶入口(僅 admin 看到「管理後台」連結) | `dashboard.html:333` + JWT role check line 17-21 |
| 9 | 統一設計 token(oklch 色彩、字體、間距) | `input.css:16-94` 與 admin `:root` 區塊對齊 |
| 10 | 表單錯誤訊息內嵌於欄位下方,符合 a11y 規範 | `.form-error` + `aria-describedby` 配對 |
| 11 | admin 所有危險操作(刪除用戶、解除�定、刪除 Logo)都先 `confirm()` | `admin/index.html:386-390, 87-90, 372, 274` |
| 12 | admin 登入拒絕非 admin 角色(入口分離) | `admin/index.html:475-477` |
| 13 | checkout 客服資訊(Discord QR / Email / LINE)即時顯示,不需等確認 | `checkout.html:271-286` |
| 14 | dashboard 各等級額度即時標記「目前」徽章 + 隱藏當前 tier 的「升級」按鈕 | `dashboard.html:65-85` |
| 15 | admin Modal 支援 Esc 關閉 + 點 backdrop 關閉 + focus trap (scroll lock) | `admin/index.html:84-98, 72-89` |
| 16 | checkout MCP 加購差額制 UI 清楚標示 | `checkout.html:226-235` |
| 17 | apply 顯示「預設白名單流程」明示,不讓用戶以為要等審核 | `apply.html:191-193` |

---

## 6. 修復優先順序建議

### Sprint 1 (P0 + 影響流程的 P1) — 必修
1. P0-1 / P0-5: Admin 硬編碼憑證
2. P0-2: login auto-redirect 忽略 redirect
3. P0-3: login vs apply 文案矛盾
4. P0-4: checkout 載入失敗跳轉
5. P1-1: admin btn-page class 不存在
6. P1-2: apply 密碼驗證 gap
7. P1-9: apply OAuth 與 email/password 重疊
8. P1-10: checkout NewebPay alert

### Sprint 2 (P1 體驗類) — 應修
9. P1-3: confirm() 內部備註外露
10. P1-4: access token 當 atlas-mcp token
11. P1-5: VIP「查看通知」placeholder
12. P1-6: VIP 過期未排除
13. P1-7: docs 連結 404
14. P1-8: admin 訂單表格無分頁

### Sprint 3 (P2 整理) — 後續
15. P2 全清單,優先順序按使用者體驗影響評估

---

## 7. 未知/待執行期驗證項目

下列發現需要執行期或後端原始碼確認,本次靜態審計無法判定:

| 項目 | 為何需執行期驗證 |
|------|------------------|
| login.html:13-32 JWT 解碼的安全影響 | 需評估 shared computer 威脅模型 |
| dashboard.html:362 「期滿前 3 天 Email 提醒」 | 需確認後端 cron job 是否真有寄信 |
| dashboard.html:91 「5 分鐘內自動開通」VIP | 需確認 vip-room.service.ts 是否真的 5 分鐘內建群 |
| checkout.html:316 SSOT 價格是否真的與後端一致 | 需比對後端 TIER_PRICE 常數 |
| admin/index.html:215 帳密是否為 production 真實憑證 | 需查 git log 是否曾 commit + 環境區分 |
| atlas-mcp token rotate API 是否已實作 | 需看 dashboard.html:172 提及的 rotate API 是否存在 |
| /api/v1/brand/active-logo 的 URL 白名單正則嚴謹度 | `/^\/public\/uploads\/logos\/[A-Za-z0-9._-]+$/` 看似嚴謹但仍待審查 |
| NewebPay 是否計畫上線時程 | P1-10 是否真為「短期不上線」需 PM 確認 |

---

## 8. 審計方法論

1. **逐檔完整讀取**: 8 個白名單檔案全檔讀完(`ipython python open().read()`),非片段
2. **行號精準定位**: 每個發現附 `檔案:行號` + 程式碼片段
3. **過濾已知修復**: commit 151a5e2(#12)、eb96176(#10)、54abc21(#7)、dea838c(#6)已修項目不重複報告
4. **9 維度全檢**: 使用者流程、表單 UX、錯誤處理 UX、i18n、a11y、RWD、一致性、前端安全 UX、admin 後台
5. **未知項目誠實標記**: 區分「靜態可判斷」vs「需執行期驗證」

---

## 9. 統計

- **總發現**: 28 條
- **P0**: 5 條
- **P1**: 10 條
- **P2**: 13 條
- **優點**: 17 條

— **審計結束** —
