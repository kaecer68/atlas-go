# atlas 數據權限分級 SSOT 表

> **Single Source of Truth(SSOT)** — go-member / hermes-authz / atlas-go 三方對齊的「資料類別 × tier × 工具 × 權限規則」對位表。
> 任何一處變更必須同步另外兩處,並提一個 PR 給業主審核。
>
> 版本:v1.0(2026-08-19)
> 對位矩陣:`atlas-index/docs/business/_tier-matrix.md` §1.1~1.5(觀測站本體 + 社群 + VIP + 自架 + 知識盔甲)
> 對位權限:`hermes-authz/hermes_authz/permissions.py` 的 `TIER_PERMISSIONS`
> 對位白名單:`hermes-authz/hermes_authz/hooks/tools.py` 的 `QUERY_TOOLS` / `BLOCKED_TOOL_PREFIXES`
> 對位 gRPC 權限:`contracts/proto/member.proto` 的 `permission keys`
> 對位 backend:`go-member/src/services/user.service.ts` 的 `resolveAccessTokenPayload`(tier→permissions 映射)

---

## 1. 五個 Tier 命名對位

| 對外名 | 內部 code | 月贊助(NT$) | 適用人群 |
|---|---|---|---|
| guest | `guest`(未登入) | 0 | 訪客只看公開 |
| 一般觀眾 | `free` | 0 | 註冊即可 |
| 白銀贊助者 | `silver` / `basic` | 300 | 加入社群看日報 |
| 黃金贊助者 | `gold` / `pro` | 600 | 社群 @atlas-bot + VIP 私人頻道 |
| 尊榮贊助者 | `platinum` / `mcp` | 1,200 | 自架 bot + 自訂 persona |

---

## 2. tier × 權限點 × atlas 工具對位表

> **資料類別** → **最低 tier**(才有此權限)→ **atlas tool 前綴**(atlas-go 端) → **hermes-authz 白名單規則**(plugin 端) → **go-member JWT tier claim**(後端端)

### 2.1 觀測站本體(atlas-go 網頁)

| 資料類別 | free | silver | gold | platinum | atlas tool 前綴 | hermes-authz 白名單 | JWT tier claim | 備註 |
|---|:---:|:---:|:---:|:---:|---|---|---|---|
| 公開觀測(今日判讀/七維雷達 3+2+2 摘要) | ✅ | ✅ | ✅ | ✅ | `atlas_quickstart` / `macro_*` (read) | 放行(perms 不需要 tool.atlas.query) | free+ | 全部 tier 包含 |
| 個股快查(報價/估值/籌碼/技術) | ✅ | ✅ | ✅ | ✅ | `stock_get_quote` / `stock_get_chips` / `stock_get_fundamentals` / `stock_get_technical` | `atlas_*` / `atlas_mcp` / `mcp__` 前綴需 `tool.atlas.query` 權限 | free+ | |
| 產業熱力圖 / 散戶情緒 / 全球宏觀 | ✅ | ✅ | ✅ | ✅ | `crossmarket_*` / `risk_*` (read) | 同上 | free+ | |
| 投資心法 / 策略排名(**免費層策略**) | ✅ 全覽 | ✅ | ✅ | ✅ | `strategy_list_active` (free tier) | `atlas_*` 需 `tool.atlas.query` | free+ | |
| 投資心法 / 策略排名(**進階策略** + 達爾文權重) | ❌ | ✅ | ✅ | ✅ | `strategy_ranker` (advanced) / `darwin_*` | `atlas_*` 需 `tool.atlas.query` | silver+ | 17 種統計 gate |
| 投資管線(pipeline 即時追蹤) | ✅ | ✅ | ✅ | ✅ | `pipeline_*` | 放行 | free+ | 預覽版限制前 3 條 |
| **組合持倉 + VaR/CVaR** | ⚠️ 1倉/10檔 | ⚠️ 3倉/30檔 | ⚠️ 10倉/100檔 | ⚠️ 無限倉/無限檔 | `portfolio_*` / `risk_get_metrics` / `risk_exposure` | `atlas_*` 需 `tool.atlas.query` | free+ (但倉位限制依 tier) | 模擬倉數量依 tier |
| **歷史回測深度** | 30 天 | 1 年 | 3 年 | 完整 | `backtest_*` | `atlas_*` 需 `tool.atlas.query` | free+ (但天數依 tier) | 回測時間窗口 |
| **每日 MCP 工具呼叫配額**(atlas-mcp 用量) | 20 | 200 | 1,000 | 無限 | 全部 atlas_* / mcp__ | 需 `mcp.access`(platinum 才有)| platinum | 第二階段 OAuth 閘道才嚴格計數 |
| 同時上線裝置 | 1 | 1 | 2 | 5 | N/A(session 管理)| N/A | free+ | go-member 強制 |
| 警示 / 觸發模板(全 12+ 觸發 + Telegram 推送) | ⚠️ 預覽前 3 | ✅ | ✅ | ✅ | `template_detector_status` / `alert_*` | 放行 | silver+(全覽) / free+(預覽) | 推送通道預設 Telegram |
| 持倉稅務快照 / 匯出 | ⚠️ 預覽 | ✅ | ✅ | ✅ | `report_get_tax_snapshot` | 需 `tool.atlas.query` | silver+ | |

### 2.2 社群互動權限(atlas-bot / 真人客服)

| 動作 | free | silver | gold | platinum | hermes-authz 規則 | JWT claim | 備註 |
|---|:---:|:---:|:---:|:---:|---|---|---|
| 加入 Discord/Telegram 官方社群(旁聽) | ✅ | ✅ | ✅ | ✅ | 放行(`chat.group.read`) | free+ | free 旁聽唯讀 |
| 在社群**發言** / 提問 | ❌ | ✅ | ✅ | ✅ | 需 `chat.group.ask` | silver+ | free 不發言 |
| **@atlas-bot 諮詢**(Discord/Telegram 群組) | ❌ | ✅ | ✅ | ✅ | 需 `chat.group.ask` + `tool.atlas.query` | silver+ | |
| **機器人每日諮詢額度**(社群)| — | 50 次/日 | 200 次/日 | 無限 | server-side rate limit | silver+ | 計數器在 hermes-authz |
| **Telegram VIP 私人頻道**加入 | ❌ | ❌ | ✅ | ✅ | 需 `chat.vip.room` | gold+ | 系統自動建立頻道 + 邀請 |
| VIP 頻道內 @atlas-bot | ❌ | ❌ | ✅ 無限 | ✅ 無限 | 需 `chat.vip.room` | gold+ | 頻道內額度獨立 |
| 真人客服(LINE@ / Email)| ✅ | ⚠️ 48h | ⚠️ 24h | ⚠️ 12h | 放行(LINE@ 不擋) | free+(SLA 依 tier) | LINE@ 只做客服 |

> **注意**:本機 (`go-member/docs/consulting-service.md`) 將 silver 額度設為 **50 次/日**(2026-08 業主定案);
> atlas 那邊的 `_tier-matrix.md` 仍為 **30 次/日**(舊版)。以本機為準,但提一個對齊 PR 給 atlas 那邊。

### 2.3 VIP 私人頻道功能(gold+)

| 功能 | silver | gold | platinum | hermes-authz 規則 | JWT claim |
|---|:---:|:---:|:---:|---|---|
| 擁有 Telegram VIP 私人頻道 | ❌ | ✅ | ✅ | 需 `chat.vip.room` | gold+ |
| 個人專屬 bot(共用型號)| ❌ | ✅ | ✅ | 放行(bot 內已限 gold+) | gold+ |
| 個人專屬 bot(**可換 persona**)| ❌ | ❌ | ✅ | 放行(platinum persona 通道)| platinum |
| 頻道歷史保留(90 天 / 永久)| — | ✅ 90 天 | ✅ 永久 | 放行 | gold+ |
| 邀請同 tier 朋友進頻道 | ❌ | ❌ | ✅ 最多 5 人 | 放行 | platinum |
| 頻道 webhook 串接 | ❌ | ❌ | ✅ | 放行 | platinum |
| 自訂 persona(語氣/知識深度) | ❌ | ❌ | ✅ | 放行 | platinum |

### 2.4 自架專屬機器人(僅 platinum)

| 功能 | platinum | atlas 端 | hermes-authz 白名單 | JWT claim |
|---|:---:|---|---|---|
| 自架 bot 透過 atlas-mcp 接入 | ✅ | `atlas-mcp` server | `atlas_*` / `mcp__` 需 `mcp.access` | platinum |
| atlas-mcp 工具配額(自備 API key) | 無限 | N/A(本地消耗)| 不限(本地計費) | platinum |
| 可串接自有資料源 / 私有倉位 | ✅ | client 端 MCP server | 客戶端控制 | platinum |
| 可自訂 system prompt / 個性 | ✅ | client 端 system prompt | 客戶端控制 | platinum |
| 提供 MCP server 託管(platform 提供)| ⚠️ 1 instance | `mcp.atlas-go.example.com` | N/A | platinum |
| 程式碼部署協助(PR review)| ✅ 每月 2 次 | atlas-index GitHub | N/A | platinum |

### 2.5 知識盔甲(atlas-wiki)

| 頁面 | guest | free | silver+ | hermes-authz | JWT claim |
|---|:---:|:---:|:---:|---|---|
| 33+ SK 知識頁(公開部分)| ✅ | ✅ | ✅ | 放行 | guest+ |
| 33+ SK 知識頁(含會員限定章節)| ⚠️ 預覽 | ⚠️ 預覽 | ✅ 全文 | 需 silver+ | silver+ |
| 5+ 條鐵律 / 12+ 觸發模板 | ✅ 閱讀 | ✅ 閱讀 | ✅ 閱讀 + 自動推送 | silver+ 才推送 | silver+ |

---

## 3. hermes-authz 白名單規則摘要

> 完整程式碼:`hermes-authz/hermes_authz/hooks/tools.py`

### 3.1 黑名單(`BLOCKED_TOOL_PREFIXES` — 對外會員一律擋)

| 前綴 | 用途 |
|---|---|
| `terminal` / `bash` / `shell` | shell 執行 |
| `write_file` / `file_write` / `patch` | 檔案寫入 |
| `execute_code` | Python sandbox 程式碼執行 |
| `delegate_task` | 子 agent 派遣(可繞過本 hook) |
| `setup_mcp` / `cronjob` / `computer_use` / `skill_manage` | 取得/修改持久權限 |
| `react_to_message` / `discord_admin` | 群組副作用 |
| `atlas_deploy` / `docker` | 部署/系統管理 |

> **不論 tier,以上工具一律被 hermes-authz 擋掉**。

### 3.2 白名單(`QUERY_TOOLS` — 需 `tool.atlas.query` 權限)

| 前綴 | 用途 |
|---|---|
| `atlas_` | atlas-go 工具(108+ 個) |
| `atlas_mcp` | atlas-mcp server |
| `mcp__` | MCP server 工具 |

> silver 以下的會員(`free`)調用上述工具會被拒,訊息:`查詢工具需要 basic 以上會員資格`。

### 3.3 其他工具(預設放行)

不屬於黑名單或白名單的工具,hermes-authz **放行**;權限控制由各工具自己實作。

---

## 4. go-member JWT tier claim 對應

> 完整程式碼:`src/utils/crypto.ts` 的 `AccessTokenPayload` + `src/services/user.service.ts` 的 `resolveAccessTokenPayload`

| tier | emailVerified? | banned? | status | permission keys |
|---|---|---|---|---|
| `free` | any | false | approved | `chat.group.read` |
| `basic` (silver) | any | false | approved | `chat.group.read` + `chat.group.ask` + `tool.atlas.query` |
| `pro` (gold) | any | false | approved | `chat.group.read` + `chat.group.ask` + `chat.vip.room` + `tool.atlas.query` |
| `platinum` (mcp) | any | false | approved | `chat.group.read` + `chat.group.ask` + `chat.vip.room` + `tool.atlas.query` + `mcp.access` |

加上 JWT payload 內 `tier` + `membershipExpiresAt` claims:
- `tier`:當前有效 tier(若過期自動降 free)
- `membershipExpiresAt`:ISO8601 過期時間;過期或空字串 → 視為 free
- `role`:admin / user(獨立於贊助 tier)

---

## 5. 變更流程(SSOT 同步)

任何 tier/權限/工具/額度的變更,必須:

1. **atlas 那邊** — 修改 `_tier-matrix.md` + `permissions.py` + `tools.py`
2. **go-member 那邊** — 修改本檔 + `seed.ts` + `payments.service` 等
3. **hermes-authz 那邊** — 修改 `permissions.py` + `tools.py`(白名單/黑名單)
4. **開 PR** — 三方各自 commit,標註 `SSOT-SYNC:` 前綴,業主審核後合併
5. **驗證** — `npm run typecheck && npm run test:run` 三方全綠

---

## 6. 已知不一致 / 待對齊

| # | 議題 | 本機(go-member) | atlas 那邊 | 狀態 |
|---|---|---|---|---|
| 1 | silver 機器人每日額度 | 50 次/日 | 30 次/日(舊版) | 需對齊 PR(以本機 50 為準) |
| 2 | gold 機器人每日額度 | 200 次/日 | 200 次/日 | ✅ 一致 |
| 3 | platinum VIP 頻道額度 | 無限 | 無限 | ✅ 一致 |
| 4 | free 群組發問 | ❌ 旁聽唯讀 | ❌ 旁聽唯讀 | ✅ 一致 |
| 5 | 銀級每日 MCP 工具呼叫配額 | 200 次 | 200 次 | ✅ 一致(預備值,第二階段 OAuth 才計數) |
| 6 | VIP 平台 | Telegram 私人頻道(v0.2)| Telegram 私人頻道(§1.3) | ✅ 一致 |

---

## 7. 變更紀錄

| 日期 | 版本 | 變更 | 作者 |
|---|---|---|---|
| 2026-08-19 | v1.0 | 初版,對位 atlas §1.1~1.5 + hermes-authz permissions/tools.py + go-member tier mapping | kaecer + atlas team |

---

## 8. 部署對齊與 SSOT 注意事項

> 本節是 go-member 內部的「部署對齊備忘」,反映 2026-08-19 平台審計發現。
> 對外的 SSOT(workspace 層)HERMES-ECOSYSTEM.md 已遷移至 a2a-dev/docs/deployment/HERMES-ECOSYSTEM.md(由 a2a-dev 統一維護)。

### 8.1 Tier → Permissions SSOT 方向(2026-08-20 修訂)

**正確方向**:
- ✅ **go-member 是 gRPC server**(port 50058)— 對外提供 `GetMembership` / `CheckPermission` 等 13 個 RPC
- ✅ **hermes-authz 是 gRPC client** — 從 go-member 查詢 user 的 tier,然後**用 hermes-authz 自己內部的 `permissions.py` `TIER_PERMISSIONS` dict 判定該 tier 有什麼 permission**
- ❌ **不是「go-member 透過 gRPC 從 hermes-authz 拿 permissions」**(早期 HERMES-ECOSYSTEM.md §3.3 寫反了,2026-08-20 修正)

**go-member 內部副本的退役路徑**:
| 副本位置 | 狀態 | 處置 |
|---|---|---|
| `src/grpc/handlers.ts` 的 `TIER_PERMISSIONS` dict | 仍在用,給 gRPC 回傳 tier→permissions 對應 | 改為從 `fixtures/tier-permissions.json` 讀(2026-08-20 已做)|
| `src/routes/membership.ts` 的 `TIER_PERMISSIONS` dict | 仍在用,給 REST membership endpoint | CI 護欄比對(2026-08-20 進行);未來改讀 fixtures |
| `fixtures/tier-permissions.json` | 從 hermes-authz 那邊 `scripts/export-tier-permissions.py` 輸出 | **本地快取**,真正 SSOT = `hermes-authz/hermes_authz/permissions.py` |
| `src/services/tier-permissions.service.ts` | 從 fixtures 讀 + 提供 service 介面 | 已上線 |

**結論**:go-member 自己**沒有 tier→permissions 的權威**,權威在 hermes-authz 那邊。go-member 的副本透過 `fixtures/tier-permissions.json` + CI 護欄保持同步。

### 8.2 Quota 兩套口徑(2026-08-20 釐清,容易混淆)

go-member `src/services/quota.service.ts` 維護**兩種獨立配額**,但**很容易混淆**:

| 維度 | Service 名稱 | 計算週期 | 用途 | Tier 對映(free / basic / pro / platinum)|
|---|---|---|---|---|
| **MCP daily quota** | `recordMcpCall()` / `getMcpQuota()` | **每日 UTC 00:00 重置** | atlas-mcp 工具呼叫次數(每日上限)| 20 / 200 / 1000 / 無限 |
| **Chat weekly quota** | `recordChatMessage()` / `getChatQuota()` | **每週重置**(TTL 7 days)| 社群發言則數(每週上限)| 3 / 無限 / 無限 / 無限 |

**典型錯誤**:把「silver 機器人每日 50 次」當成 MCP quota。
- ❌ **不是** MCP daily quota — 那個是 200/日
- ✅ **silver 機器人每日 50 次**是「機器人訊息額度」,在 atlas 那邊的 _tier-matrix.md §1.2 有定義
- 這是**第三個維度**(機器人每日對話則數),不是 go-member 的 MCP/Chat quota

**go-member 內部目前只實作 MCP daily + Chat weekly 兩套**。機器人訊息額度(50/日)在 atlas 內部實作,go-member 不計數。

### 8.3 hermes-bot 架構定位(2026-08-20 釐清)

**hermes-bot 是獨立 bot adapter 服務**,不是 hermes-authz 的 plugin:

| 服務 | 類型 | 部署 | 職責 |
|---|---|---|---|
| **hermes-bot**(`~/workspace/hermes-bot/`)| 獨立 Fastify server(:4001)| Node.js + npm + launchd(未上線)| Telegram / Discord **webhook 接收**,處理 `/start bind_<token>` 指令,打 go-member internal API redeem token |
| **hermes-authz**(`~/workspace/hermes-authz/`)| atlas plugin(plugin.yaml)| Python + uv venv| **gRPC client**,從 go-member 查 user tier,做工具級權限守門 + 平台分流 |

**分工合理性**:
- ✅ 綁定流程(用戶透過 bot /start 把 platform_user_id 連到 go-member user)→ hermes-bot 負責
- ✅ 發問對話(用戶在群組 @atlas-bot 問台股問題)→ atlas 那邊 + hermes-authz 守門 負責
- 兩者**介面分離**:hermes-bot 只用 HTTP REST 打 go-member,不需要 gRPC;hermes-authz 只用 gRPC 打 go-member,不需要 webhook

**重要安全注意**:
- ⚠️ **hermes-bot 的 Telegram bot token ≠ hermes-authz 那邊的 Telegram bot token**
- ⚠️ **hermes-bot 的 Discord bot token ≠ hermes-authz 那邊的 Discord bot token**
- 兩者是**不同 bot 身份**,處理不同業務:
  - hermes-bot 的 bot = 「平台綁定 bot」(處理 /start bind_<token>)
  - hermes-authz 那邊的 bot = 「群組聊天 bot」(處理 @atlas-bot 問問題,如有)
- 共用同一 token 會導致 webhook URL 衝突,兩個業務互相干擾

**go-member 端的內部 API 設計**:
- `POST /api/v1/platforms/internal/bind-token/redeem`(給 hermes-bot 呼叫)— 不需要登入,token 本身就是身份證明
- `POST /api/v1/internal/quota/mcp/record`(給 atlas-mcp 呼叫)— 記錄 MCP 工具呼叫
- `POST /api/v1/internal/quota/chat/record`(給 atlas-chat 呼叫)— 記錄群組訊息

這三支內部 API 的「內部呼叫者」是不同的服務,**不要混用**。

### 8.4 SSOT 變更的工程保證(2026-08-20 建立)

| SSOT 來源 | 同步機制 | CI 護欄 |
|---|---|---|
| hermes-authz 那邊 `contracts/proto/member.proto` | 手動 `cp` + `npm run build` 自動複製到 dist | `.github/workflows/ssot-check.yml` proto drift check |
| hermes-authz 那邊 `permissions.py` 的 `TIER_PERMISSIONS` | `scripts/export-tier-permissions.py` 輸出 JSON → `fixtures/tier-permissions.json` | `.github/workflows/ssot-check.yml` tier-mapping drift check |
| go-member `src/services/quota.service.ts` 的 `MCP_LIMITS` / `CHAT_LIMITS` | 此為 go-member 內部,沒有外部 SSOT 同步需求 | `ssot-check.yml` 數值錨點比對(2026-08-20 加)|

**CI 護欄觸發條件**:push 或 PR 到 `main` branch → 自動跑 drift check + typecheck + test + build。

**手動檢查**:
```bash
# go-member 本地
cd ~/workspace/go-member
bash scripts/sync-tier-permissions.sh  # 從 hermes-authz 拉最新 fixtures
npm run typecheck && npm run test:run  # 跑測試確認

# hermes-authz 本地
cd ~/workspace/hermes-authz
bash scripts/check-proto-drift.sh  # 確認 proto 跟 go-member 一致
.venv/bin/python -m pytest          # 跑 51 個權限測試
```

### 8.5 變更紀錄(本節)

| 日期 | 版本 | 變更 | 作者 |
|---|---|---|---|
| 2026-08-20 | v1.1 | 加 §8 部署對齊與 SSOT 注意事項(反映審計發現) | kaecer |
