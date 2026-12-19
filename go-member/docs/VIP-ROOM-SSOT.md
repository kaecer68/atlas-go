# VIP 房 SSoT（單一真相來源）— 角色、綁定、配房、生命週期

> **這份是技術/營運 SSoT。** 對外話術與會員權益條款看 [VIP 房會員權益](./vip-room.md)（金級/尊榮規範）；
> 這一頁定義「系統裡誰是誰、什麼動作有什麼後果、哪張表是真相」。
> **改動 VIP 相關程式或資料前，先讀這份。**（2026-09-22 建立，起因：把「公開服務窗口帳號」誤當成會員身分綁定）

---

## 0. 一句話

**綁定（binding）、配房（allocation）、開通（provisioning）是三件不同的事；把服務窗口帳號當成會員身分是最容易犯的錯。**

---

## 1. 四個角色（誰是誰）

| 角色 | 實體 | 職責 | 不是什麼 |
|---|---|---|---|
| **公開服務窗口** | Telegram bot `@hermes_zvbm4z6vpz3y2fc6_bot`（顯示名 **Atlas-Go**）＝ hermes `consultant` profile | **全部公開群組**（Telegram／Discord）的統一對外服務窗口 | ❌ 不是會員身分、❌ 不該是「某位會員的 Telegram」 |
| **VIP 房管理 bot** | 目前＝ ⚠️ **與公開服務窗口共用同一顆 token**（`TELEGRAM_BOT_TOKEN`） | 在 VIP 房內服務、發邀請連結、DM 通知 | ⚠️ 角色重疊：待分離（§7） |
| **VIP 房（pool）** | Telegram `Atlas-Go-VIP-1/2/3`、Discord `atlas-go-vip-1/2/3`（共 6 間） | 付費會員的專屬房間，**一間同時只配給一位會員** | ❌ 不是公開群組；`ATLAS-GO AI 台股觀測站` 的定位見 §7 |
| **會員本人平台身分** | Telegram user id／Discord user id（例：`8387647295` = 業主本人 `Kaecer Chan`，private account） | 收 DM、讓 authz 查得到會員等級 | ❌ 不是 bot／不是服務窗口帳號 |

> 查身分的方式：`getChat?chat_id=<id>` → `type=private` 且 `first_name/username` 是人名 = 會員本人；
> bot 的 id 是另一組（`getMe` 取得）。

---

## 2. 三個不可混用的概念

| 概念 | 真相表 | 意思 | 誰決定 |
|---|---|---|---|
| **綁定 binding** | `user_platforms (platform, platform_user_id, user_id)` | 「這位會員的 Telegram／Discord 是哪一個帳號」 | 會員自己點一鍵連結；或管理員代綁／寄送邀請 |
| **配房 allocation** | `vip_room_pool.assigned_to` ＋ `vip_rooms.channel_id` | 「他拿到哪一間房」（專屬、與會籍效期連動） | 系統自動：升 pro/platinum 時從池子取一間 |
| **開通 provisioning** | `vip_rooms.status / invite_link / notify_sent_at` | 「邀請與通知送了沒」 | 自動：綁定後、升級後、或管理員「重試/恢復」 |

**關係**：`配房` 需要先有 `綁定`（否則不知道要把邀請發給誰）→ 因此 **未綁定時房間會停在 `pending` 並記下原因**。

**硬規則**
- ❌ **禁止把公開服務窗口帳號綁成會員身分**：那會讓「服務窗口」出現在會員綁定名單，且無法分辨實際上線的是誰。
- ✅ 綁定一律使用**會員本人**的帳號（private account），或請對方自己點連結完成。
- ✅ 一間房只能配一位會員；一位會員最多一間房（`vip_rooms.user_id`）。
- ✅ 所有管理動作寫 `admin_audit_logs`（含 `platform.bind`、`platform.bind_invite_sent`、`vip_room.suspend/release/revoke`、`platform.unbind_all`）。

---

## 3. 生命週期狀態機

`vip_room_status` = `pending | active | suspended | expired | closed`

```
（升 pro/platinum）
        │  有綁定且池子有房
        ▼
     active ──暫停──► suspended ──恢復(重試)──► active
        │                │
        │                └──釋放/解除──► closed（池子回收）
        └──到期(政策)──► suspended(預設) 或 closed(release)
```

### 四個操作的差異（**照這張表按，不要憑感覺**）

| 動作 | 按鈕顏色 | 房間狀態 | 池內群組 | 紀錄 | 可否復原 |
|---|---|---|---|---|---|
| **暫停** suspend | 🟡 黃 | `suspended` | **保留指派**（別人不能用） | 保留 | ✅ 按「重試/恢復」原房回來 |
| **重試/恢復** | 🔵 藍 | `active` | 沿用原指派 | 保留 | — |
| **釋放房間** release | 一般 | `closed` | **回 `available`** | 保留（歷史） | ❌ 需重新配房 |
| **解除（收回）** revoke | 🔴 紅 | 紀錄**刪除** | **回 `available`** | 刪除（audit log 保留快照） | ❌ 需重新配房 |
| **寄送邀請** | 🔵 藍 | 不變 | 不變 | 無 | — |
| **解除綁定** unbind | 🔴 紅 | 不變（房間會停在 pending） | 不變 | 綁定刪除 | 需重新綁定 |

### 到期自動處理（`settings.vip_expiry_policy`）
- `suspend`（**預設**）：到期 → 標 `suspended`，**保留房間指派**（續訂原房恢復）。
- `release`：到期 → 標 `closed`，**池內群組回 available**（續訂重新分配）。
- 掃描排程：`src/expiry-cron.ts`，啟動時 + 每 6 小時（`runExpiryDowngrade` → `triggerVipRoomTierExpired`）。
- 後台位置：**收款與客服設定 → VIP 房到期政策**。

---

## 4. 標準營運流程（人工對帳版）

1. 會員申請 → 後台「訂單管理」**確認收款** → 自動升級會員等級 → 自動觸發配房。
2. **若該會員還沒綁定** → 房間停在 `pending`（`last_error` 會寫明原因）。
   後台「平台綁定」或「VIP 房管理」按 **寄送邀請** → 系統寄一鍵連結到會員註冊信箱。
3. 會員在 Telegram 點連結並按 Start → **自動完成綁定＋自動配房＋DM/Email 通知**（不需人工重試）。
4. 會籍到期 → 依政策自動 `suspended` 或 `closed`。
5. 特殊情況（換帳號、錯配、退款）→ 用 §3 的四個操作處理，並在 audit log 留痕。

**池子維護**：`vip_room_pool` 的 `available` 數量就是「還能容納幾位新付費會員」；
新群組要先以管理端 `POST /admin/vip-rooms/pool` 註冊（會用 Bot API 驗證 bot 是管理員且能建邀請連結）。

---

## 5. 每日檢查清單（管理員 3 分鐘）

- [ ] 池子 `available` 是否足夠（不足就補群組）
- [ ] `vip_rooms` 有沒有 `pending`（看 `last_error`：缺綁定／缺 token／池空）
- [ ] 綁定名單有沒有「非人類帳號」（服務窗口/bot 被誤綁）
- [ ] 到期名單是否照政策處理（`suspended` 保留 or `closed` 釋放）

後台路徑：**VIP 房管理**（房間狀態＋卡住原因＋操作）、**平台綁定**（綁定名單＋解除）。

---

## 6. 與其他文件的關係

| 文件 | 內容 |
|---|---|
| `go-member/docs/vip-room.md` | 對外會員權益（金級/尊榮、頻道保留、可邀請朋友…） |
| `go-member/docs/private-bot.md` | 個人專屬機器人 |
| **本檔 `go-member/docs/VIP-ROOM-SSOT.md`** | 系統角色、綁定/配房/開通三分、狀態機、營運流程、護欄 |
| `configs`/env | `TELEGRAM_BOT_TOKEN`（VIP 房管理，目前與公開窗口共用）、`VIP_EXPIRY_POLICY`（預設 suspend） |
| `HERMES_AUTHZ_VIP_CHAT_IDS`（hermes 各 profile `.env`） | authz 認定的 VIP 房 chat id 清單；**新配的房間必須同步在這裡**，否則 VIP 房會被當成社群群組判斷 |

## 7. Bot 管理模型（業主問「用戶變多我怎麼管那麼多 bot」）

**核心事實：bot 數量不隨會員數成長。** 一顆 Telegram bot 可同時服務**無限多個群組**；
會成長的是「**房間數**」（每位付費會員一間），而房間由 pool + 自動配發管理，不是人工開 bot。

### 7.1 目前實際只有 3 顆 bot

| # | Bot | 職責 | 出現場合 |
|---|---|---|---|
| 1 | `@hermes_zvbm4z6vpz3y2fc6_bot`（顯示名 Atlas-Go，= hermes `consultant`） | **公開服務窗口**：所有公開群組（TG／Discord） | 公開社群 |
| 2 | （目前**借用同一顆 token** `TELEGRAM_BOT_TOKEN`） | **VIP 房管理**：房內服務、發邀請連結、DM 通知 | 私人 VIP 房 |
| 3 | `@atlas_bind_bot`（hermes-bot repo） | **綁定窗口**：使用者點一鍵連結時兌換 token | 1:1 私訊 |

> 尊榮（platinum）的「個人專屬機器人」**不是 Telegram bot**，而是會員自架 `atlas-mcp`（見 `go-member/docs/private-bot.md`）
> → 我們管理的是 **API key**，不是 bot。**沒有「一會員一 bot」這種事。**

### 7.2 建議：2 顆就好（公開窗口 + VIP 管理）

| 方案 | bot 數 | 優點 | 缺點 |
|---|---|---|---|
| A. 現況（全共用） | 1 | 最省事 | 角色混淆：VIP 通知以「公開窗口」身分發出；會員分不清哪個是官方 |
| **B. 分離（建議）** | **2** | 角色清楚、DM 身分正確、出事可分別停用 | 多一把 token 要保管 |
| C. 每個 tier 一顆（未來） | 3-4 | 品牌／限流分流 | 管理成本上升，現階段不需要 |

**選 B 的做法**：新增 `VIP_TELEGRAM_BOT_TOKEN`（例：`@atlas_vip_bot`）→ 把它加入 6 間房為管理員 →
`vip-room.service` 的 invite/DM/promote 全走這顆；公開窗口維持 `@consultant`。

### 7.3 什麼時候才需要「更多」VIP bot？

1. **DM 限流**：Telegram 對 bot 發訊息約 30 msg/s；若一次大量通知被擋 → 加 bot 分流。
2. **單一 bot 被檢舉／限制**：備援 bot 可即時接手。
3. **品牌分眾**（例如金級／尊榮不同形象）。

做法（未來擴充）：`vip_room_pool` 增加 `bot_id` 欄位，房間按 bot 分片；程式依房間所屬 bot 發送。
**目前 6 間房 → 完全不需要。**

### 7.4 管理實務（房間多起來時怎麼管）

| 面向 | 做法 | 現況 |
|---|---|---|
| 命名 | `Atlas-Go-VIP-N`（避免用產品名當房名） | 有 1 間叫「ATLAS-GO AI 台股觀測站」待改名 |
| 清冊 | 本 SSoT §8 表格 + 後台「VIP 房管理」頁 | ✅ 已有 |
| 配發 | 系統自動（升級時從 pool 取） | ✅ 已有 |
| 補池 | `available` 低於門檻 → `autoProvisionPool` 自動建房（MTProto） | ✅ 已有 |
| 回收 | 暫停／釋放／解除（§3） | ✅ 已有 |
| 稽核 | `admin_audit_logs` | ✅ 已有 |

---

## 8. 2026-09-22 實地盤點（業主問「我怎麼記得住編號」後補）

### 8.1 怎麼認出一間房（不要用 id 認）

管理端一律以「**標題 + 成員數 + 邀請連結**」辨識，並在 VIP 房頁直接提供「開啟群組 ↗」。
自行查詢（在 iMac 上）：

```bash
TOK=$(grep -E '^TELEGRAM_BOT_TOKEN=' ~/workspace/go-member/.env | cut -d= -f2-)
curl -sS "https://api.telegram.org/bot$TOK/getChat?chat_id=<ID>"            # title / type / invite_link
curl -sS "https://api.telegram.org/bot$TOK/getChatMemberCount?chat_id=<ID>" # 成員數（判別空房 vs 真社群）
```

| 線索 | 意義 |
|---|---|
| `members = 2` | **預建空房**（你 + bot）——還沒有人入住 |
| `members` 明顯 >2 且在運作 | 真正的社群／已入住的房 |
| `type=group` + id 形如 `-53…` | 一般群組（MTProto 建立） |
| `type=supergroup` + id 形如 `-1004…` | 超級群組（自動建群路徑產生） |

### 8.2 現況盤點結果（2026-09-22）

| 房間 | 標題 | 成員 | 判定 |
|---|---|---|---|
| `-5387834158` | ATLAS-GO AI 台股觀測站 | 2 | **預建空房**（名稱容易誤會成公開社群，建議改名 `Atlas-Go-VIP-4`） |
| `-5394320783` | Atlas-Go-VIP-1 | 2 | 預建空房（曾配給業主的測試帳號，已可收回） |
| `-5456970104` | Atlas-Go-VIP-2 | 2 | 預建空房（可用） |
| `-5545324952` | Atlas-Go-VIP-3 | 2 | 預建空房（可用） |
| `-1004427077584` | VIP E2E 測試群 202608201321 | 2 | **測試殘留**（在 `HERMES_AUTHZ_VIP_CHAT_IDS` 內，建議清掉） |
| `-1004460605995` | VIP 私人頻道 自動建群 202608201322-1 | 2 | **測試殘留**（同上） |
| Discord ×3 | atlas-go-vip-1/2/3 | — | 預建空房（可用） |

> ⚠️ 也就是說：**目前沒有任何一間「真的在運作的 VIP 房」**，全部是 8/20 建立的預建空房／測試殘留。
> authz 名單裡的兩個 `-1004…` 是 E2E 測試留下的，應清掉；否則它們會被當成 VIP 房判斷。

### 8.3 ⚠️ 第三種矛盾：dashboard 上的「共用 VIP 房」連結

`src/public/dashboard.html` 對會員顯示的是**固定的共用邀請連結**
`https://t.me/+sT1C5YDVkLY3NjE1`（標題「Telegram VIP 房／黃金・尊榮限定」），
但它**不屬於 pool 內任何一間房**。

→ 這與「**一人一房**」（pool 模型，2026-08-20 業主拍板）互相矛盾：會員照 dashboard 點進去會進到一間**共用**的房，
而不是系統配給他的專屬房。**這是待決事項**：
- 若採 **一人一房**（現行程式實作）→ dashboard 應移除該連結，改成「你的專屬房邀請已寄到你的 Email／Telegram 私訊」。
- 若其實要 **共用一房**（金級全部進同一間）→ 那 pool 的「一人一房」模型要改，SSoT 與程式都要跟著調整。

---

---

## 10. 會員層級 → 房間模型（2026-09-22 業主定案）

| 層級 | 房間模型 | 誰在房裡 | 我們要管理什麼 |
|---|---|---|---|
| 一般會員（free） | **開放社群**（與他人共用） | 所有免費會員（唯讀） | 社群權限（唯讀 gating） |
| **銀級（basic）** | **開放社群，多人一個群組**（可發言） | 所有付費銀級以上 | 社群權限（`chat.group.ask`） |
| **黃金（pro）** | **一人一房**（pool 配發專屬房） | 只有該會員 | 房間配發／回收／生命週期 |
| **尊榮（platinum）** | **自架機器人**（會員自己的 bot／agent 接 atlas-mcp） | 會員自己的環境 | **只管 atlas-mcp token 的權限與生命週期**，不管房間、不管 bot |

**推論（待修正 dashboard）**：
- 「共用房」只屬於 **銀級／一般**（開放社群）；**黃金／尊榮不該有共用房**。
- `src/public/dashboard.html` 目前把一個**固定共用邀請連結**標成「Telegram VIP 房／黃金・尊榮限定」→ 標籤與模型不符，
  且該連結經 MTProto `messages.checkChatInvite` 實測為 **INVITE_HASH_EXPIRED（已失效）**。
- 應改為：黃金以上顯示「你的**專屬房**邀請由系統寄送（Email／Telegram 私訊）」；尊榮顯示 atlas-mcp token 區塊。

## 11. VIP bot 角色分離（2026-09-22 業主定案方向）

| Bot | 角色 | Token 來源 |
|---|---|---|
| `@hermes_zvbm4z6vpz3y2fc6_bot`（Atlas-Go，= hermes `consultant`） | **公開**：所有公開群組的統一服務窗口 | `TELEGRAM_BOT_TOKEN` |
| （新）VIP 房管理 bot | **VIP**：私人房間的邀請／通知／身分確認 | `VIP_TELEGRAM_BOT_TOKEN` |

**程式端已就緒（本 PR）**：
- `TELEGRAM_BOT_TOKEN` 與 `VIP_TELEGRAM_BOT_TOKEN` 已分離；VIP 房相關路徑（pool 註冊驗證、配房邀請、
  通知 DM、promoteSelf、getMe/getChat/getChatMember）全部走 VIP token。
- **未設 `VIP_TELEGRAM_BOT_TOKEN` 時行為與現在完全相同**（沿用公開窗口 token）→ 可隨時切換、零風險。

**待辦（業主需先做的一步）**：在 Telegram 用 **@BotFather** 建立新 bot 並取得 token
（`/newbot` → 命名 → 取得 `123456:ABC…`）。這一步**必須由你本人**在 Telegram 完成（BotFather 是對話式，
自動化不可靠）。取得後把 token 給我，我會：
1. 寫入 `VIP_TELEGRAM_BOT_TOKEN`（iMac `~/workspace/go-member/.env`）
2. 把該 bot 加進 4 間 TG VIP 房並設為管理員（金/尊榮房間）
3. 可選：在 hermes 建一個 `vip` bot profile（SOUL＋`bot_mode`），讓它有自己的角色與 gateway
4. 重啟服務並用 `getMe` 驗證兩顆 bot 身分正確

## 12. 待決 / 已知缺口（誠實清單，2026-09-22 更新）

1. **dashboard 的「共用 VIP 房」連結與一人一房模型矛盾**（§8.3）→ 需業主拍板：一人一房 or 共用一房。
2. **VIP 房管理 bot 與公開服務窗口分離**（§7.2 方案 B）：目前共用 `TELEGRAM_BOT_TOKEN`。
3. **authz 名單清理**：`HERMES_AUTHZ_VIP_CHAT_IDS` 目前含兩個 E2E 測試殘留（`-1004427077584`、`-1004460605995`），
   應移除；並確認要保留的房間清單（`-5387834158`、`-5394320783`、`-5456970104`、`-5545324952`）。
4. **房間改名**：`ATLAS-GO AI 台股觀測站`（`-5387834158`）建議改為 `Atlas-Go-VIP-4`（可用 Bot API `setChatTitle`，bot 需為管理員）。
5. **付款後全自動**（自動寄綁定邀請）：等信用卡／自動對帳上線後再補（目前人工確認收款）。
6. **垃圾桶機制**：「解除(收回)」目前是硬刪除 + audit log 快照；若要可還原，未來加 `trashed_at` 軟刪。
7. **自架 runner 併發＝1**：CI 已從 19 分降到約 1 分，但同時只能跑一個 job。
