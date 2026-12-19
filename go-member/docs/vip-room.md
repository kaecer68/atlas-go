# atlas 金級「Telegram VIP 私人頻道」使用規範
> ⚙️ **系統/營運 SSoT 見 [`VIP-ROOM-SSOT.md`](./VIP-ROOM-SSOT.md)**（角色、綁定 vs 配房、狀態機、操作後果、護欄）。


> **本文件對外公開**，說明金級（含）以上會員可使用的「Telegram 私人頻道」VIP 服務。
> 與銀級的「群組機器人諮詢」差異在於：**獨立私人頻道 + 個人專屬機器人 + 歷史可保留 + 尊榮可邀請朋友**。
>
> 版本：v0.2（2026-08-19 平台策略修正 — VIP 改為 Telegram 私人頻道）
> 對位矩陣：[`_tier-matrix.md`](https://github.com/kaecer68/atlas-index/blob/main/docs/business/_tier-matrix.md) §1.3

---

## 1. 什麼是 Telegram VIP 私人頻道？

### 1.1 一句話定義

**一個由 atlas 系統建立、只有你（+ 受邀者）與你的專屬機器人在裡面的 Telegram 私人頻道，不是 1:1 私訊。**

### 1.2 與「社群」的差別

| 面向 | 社群（銀級 Discord / Telegram） | VIP 私人頻道（金級 / 尊榮） |
|------|---------------------------|------------------------|
| 平台 | Discord / Telegram 公開社群 | **Telegram 私人頻道** |
| 誰可以看到 | 所有會員 | **只有你**（+ 受邀者，僅尊榮） |
| 機器人 | 共用型號（atlas-bot） | **個人專屬**（可換 persona，僅尊榮） |
| 對話歷史 | 公開頻道，前 30 天可見 | **私人保留**（金級 90 天 / 尊榮永久） |
| 額度 | silver 50/日 / gold 200/日 / platinum 無限 | 同等 tier 額度 |
| 噪音 | 多人發言，可能干擾 | 安靜、專注 |
| 退出 | 隨時離開社群 | 帳號停用後頻道保留 30 天,之後刪除 |

### 1.3 為什麼是「私人頻道」而不是「1:1 私訊」?

- **支援多人**：尊榮可邀請最多 5 位同 tier 朋友（家庭 / 小型研究群組）
- **歷史保留更完整**：Telegram 頻道支援管理員控制的歷史,符合「保留 90 天 / 永久」政策
- **機器人 persona 綁定到頻道**:尊榮換 persona 時,頻道內機器人即時切換,不需要重新建立
- **可串接 webhook**：尊榮的 webhook 推送對象是「頻道事件」,頻道模型比私訊更適合做自動化

---

## 2. 怎麼開通？

### 2.1 開通流程(全自動方案 A2 — 預建群組池,2026-08-20 業主拍板)

> **背景**: Telegram Bot API 10.x(2026)已移除 `createSupergroup` / `createNewGroup` / `createNewChannel`
> （iMac 實測全 404），bot 無法再自動建立群組。全自動開通改為 **A2 預建群組池**：
> 管理員一次性預建 N 個私人群組（bot 設為 admin）→ 註冊進池 → 會員開通時**秒級分配**，全程零人工。

```
[一次性] 管理員在 Telegram App 預建 N 個私人群組 + 把 bot(Atlas-Go) 加入並設為 admin
    ↓
[一次性] admin API POST /api/v1/admin/vip-rooms/pool { channelId } 註冊進池
    （系統驗證: getChat 存在 → bot 是 admin → 可建 invite link;失敗回 reason 不寫池）
    ↓
[自動]  會員升 pro/platinum（admin PATCH /users/:id 或付款成功）
    ↓
[自動]  ensureVipRoom 從池分配一個群組(status available → assigned)
    ↓
[自動]  bot createChatInviteLink(30 天 TTL) → vip_rooms 寫 active
    ↓
[自動]  Email + Telegram 私訊通知用戶「你的 VIP 頻道已建立」(含邀請連結)
    ↓
[自動]  用戶點擊邀請連結加入頻道,與個人專屬 bot 互動
```

**池管理(admin)**:
- `GET /api/v1/admin/vip-rooms/pool` — 列出群組 + 統計(available/assigned/disabled)
- `POST /api/v1/admin/vip-rooms/pool` — 註冊新群組進池(驗證 bot admin)
- `DELETE /api/v1/admin/vip-rooms/pool/:id` — 停用群組(不再分配)
- `POST /api/v1/admin/vip-rooms/pool/:id/re-enable` — 重新啟用

**池耗盡**: 會員開通時池無 available → vip_rooms 記 `pending` + lastError
「VIP 群組池無可用群組」→ admin 補群組後 `POST /users/:userId/vip-room/retry` 重試(秒級)。

> **「系統提供頻道 + 綁定加入」模型**:用戶**不自行建立**頻道,而是系統從池分配並邀請;這保證:
> - 頻道由 atlas 控制（管理員、權限、機器人 persona 都由 atlas 配置）
> - 帳號升級取消時,頻道由 atlas 清理
> - 用戶 Telegram 帳號綁定 go-member 帳號後,後續 webhook / 通知都以頻道為目標

### 2.1-A1 MTProto 全自動建群(2026-08-20 已上線,commit 93b75d5)

A2 的「預建群組」仍需管理員一次性人工(在 Telegram App 建群 + 設 bot admin)。
**A1(MTProto user session)** 連建群都全自動 — 業主已提供帳號(TG_API_ID/HASH/PHONE, .env gitignored):

1. 登入: `npx tsx scripts/mtproto-login.ts --wait`(驗證碼流程;phoneCodeHash 存
   `.mtproto-login-state.json` 避免重送失效;成功後 session 存 .env `TG_SESSION_STRING`)
2. 建群: `mtprotoCreateGroup(title)` — `channels.createChannel(megagroup=true)` 建超級群
   → 拉 bot(@TG_BOT_USERNAME)進群 → `channels.editAdmin` 設 bot 為 admin →
   `messages.exportChatInvite` 邀請連結(30 天)
3. 入池: `autoProvisionPool('telegram', count)` MTProto 建群 → `addPoolGroup` 驗證(bot admin + invite)入池
4. 池空自動補: `ensureVipRoom` 池空 + MTProto 可用 → 自動補建 1 群再分配(不再 pending 等人)
5. admin 手動補池: `POST /api/v1/admin/vip-rooms/pool/auto-provision {platform, count}`
6. 節流: 建群間隔 > `VIP_ROOM_MT_PROTO_INTERVAL_MS`(預設 10s,防 Telegram 風控)

與 A2 並存:預建池優先,池空自動補。真實 e2e 已驗證(2026-08-20): 群組 -1004427077584 /
-1004460605995,bot = administrator,invite link 正常,已入池。

### 2.2 開通後能做什麼？

- ✅ 在 Telegram 私人頻道問機器人白話問題（額度依 tier）
- ✅ 機器人會記得你的對話脈絡（同一頻道內）
- ✅ 機器人會記得你的偏好（持倉關注股、風險承受度）
- ✅ 可隨時調用 12+ 觸發模板（個人化推送,推到頻道）
- ✅ 尊榮:可邀請最多 5 位同 tier 朋友進入頻道

---

## 3. 個人專屬機器人

### 3.1 金級：共用型號

- 金級機器人**語氣、個性、知識深度**皆為標準設定
- 多金級用戶共用同一個底層模型（僅資料隔離）

### 3.2 尊榮：可換 persona

尊榮會員可在自己的頻道內設定機器人的：
- **語氣**：嚴肅 / 輕鬆 / 鼓勵型
- **知識深度**：入門 / 進階 / 量化
- **回答格式**：簡短 / 詳盡 / 表格

設定方式：登入 → 帳號 → 機器人 persona → 選擇 / 自訂（變更即時套用到你的頻道）

### 3.3 機器人的「記憶」

| 記憶類型 | 金級 | 尊榮 |
|---------|------|------|
| 對話脈絡（同一頻道內）| ✅ | ✅ |
| 跨對話記憶 | ⚠️ 30 天內 | ✅ 永久 |
| 持倉關注股 | ✅ | ✅ |
| 風險承受度偏好 | ❌ | ✅ |

---

## 4. 頻道歷史保留

### 4.1 金級：90 天

- 對話紀錄保留 90 天
- 90 天後自動刪除
- 用戶可隨時手動刪除個別對話
- 用戶可隨時下載完整對話紀錄（JSON / Markdown）

### 4.2 尊榮：永久（至停用後 30 天）

- 對話紀錄永久保留
- 帳號停用後 30 天內自動刪除（給用戶緩衝期反悔）
- 隨時可下載
- 隨時可手動刪除

### 4.3 用戶權利

| 動作 | 做法 |
|------|------|
| 下載對話紀錄 | 登入 → 帳號 → 資料 → 下載（JSON / MD） |
| 刪除對話紀錄 | 登入 → 帳號 → 資料 → 刪除（立即生效，3 天內完成） |
| 匯出 PDF | 暫不提供（規劃中） |
| 匯出至 Notion / Obsidian | 暫不提供（規劃中） |

---

## 5. 尊榮限定功能

### 5.1 可邀請同 tier 朋友進入頻道

- 尊榮可邀請**最多 5 位**其他尊榮會員進入自己的頻道
- 邀請方式：輸入對方 Email / Discord ID / Telegram ID
- 被邀請者需是尊榮會員 + 同意（會收到通知）
- 可隨時移除

**使用場景**：
- 家庭 / 朋友共同研究
- 小型投資俱樂部
- 學生研究小組

### 5.2 頻道 webhook

- 尊榮可獲得一個 webhook URL
- 任何頻道事件 / 觸發可推送到外部系統（如自家 CRM、Slack、Discord 其他頻道）
- 用途：自動化記錄、跨平台整合

**範例**：
```
[VIP 私人頻道]
機器人：「⚠️ trigger-margin-350b 已觸發」
        ↓ (webhook 推送)
[你的 Slack #trading 頻道]
機器人（推送）：「⚠️ trigger-margin-350b 已觸發」
```

### 5.3 自訂 persona

詳見 §3.2。

---

## 6. 使用注意事項

### 6.1 合理使用

- ✅ 問台股問題、查資料、解讀數據
- ✅ 個人化研究、私人筆記
- ⚠️ 大量對話（額度限制會擋掉）
- ❌ 商業轉售（atlas 帳號禁止分享）

### 6.2 機器人限制

- 機器人**不是 24/7 即時回應**（尖峰時段可能延遲 30 秒）
- 機器人**無法記住跨帳號**的對話
- 機器人**無法主動聯絡**你（除觸發模板推到頻道）

### 6.3 隱私保證

- 頻道**端對端加密**（Telegram 平台層級保證）
- atlas **不會**主動查看對話內容（除以下情況）：
  - 法律強制（法院命令、執法要求）
  - 用戶主動回報錯誤（會查看該對話以修正）
  - 帳號違規調查（管理員有限度查看）

---

## 7. 系統維護與可用率

### 7.1 維護公告

- 金級：維護前 **7 天** Email 通知
- 尊榮：維護前 **14 天** Email + Telegram 通知
- 緊急維護：盡可能提前 24 小時，否則事後報告

### 7.2 可用率承諾

- 金級：**99.5%**（每月最多 3.6 小時停機）
- 尊榮：**99.9%**（每月最多 43 分鐘停機）

### 7.3 補償政策

- 若實際可用率低於承諾：依比例退費當月費用
- 例：尊榮承諾 99.9%，實際 99.0%（當月停機 7.2 小時）→ 退當月費用 0.9% × 1200 = 10.8 元
- > 退費會在下個計費週期自動抵扣

---

## 8. 升級到金級 / 尊榮的步驟

### 8.1 從銀級升金級

1. 登入 → 帳號 → 升級
2. 選擇金級（差額按比例計算，見 membership.md §4.1）
3. 付款 → 5 分鐘內系統建立 Telegram VIP 私人頻道
4. Email + Telegram 通知頻道邀請連結

### 8.2 從金級升尊榮

1. 同上，差額按比例
2. 升級後**已有的 VIP 頻道保留**
3. 個人機器人會自動切換到「可換 persona」模式
4. 頻道邀請朋友 / webhook 等尊榮功能解鎖

---

## 9. 取消 / 降級

### 9.1 取消金級 / 尊榮

- 詳見 [`membership.md` §6](membership.md)
- 當期仍可使用至週期結束
- 週期結束後降為 silver
- **VIP 私人頻道保留 30 天**（用戶可下載對話紀錄）,之後刪除

### 9.2 從尊榮降金級

- 當期不退款
- 下個週期生效
- 已可換 persona 的設定**重置為標準**
- webhook、邀請朋友的功能失效（頻道仍保留,但功能降級）

---

## 10. 開放問題（待業主拍板）

| # | 問題 | 預設 |
|---|------|------|
| Q-resolved | VIP 聊天室平台 | **Telegram 私人頻道**(已修正,2026-08-19) |
| Q-resolved | 1:1 私訊 vs 群組頻道 | **群組頻道**(支援多人 + 歷史保留 + webhook) |
| Q-resolved | VIP 是否自動開通 | **是**,升級後 5 分鐘內系統建立頻道 + 邀請用戶 |
| Q-new | 歷史紀錄搜尋功能 | 提供（關鍵字搜尋） |
| Q-new | webhook 安全性 | 需 Bearer Token 驗證 |
| Q-new | 邀請朋友的權限細節 | 被邀請者需是尊榮、需同意、可隨時退出 |
| Q-new | 是否支援多頻道（一個帳號多個 VIP 房） | 暫不支援（每帳號一房） |
