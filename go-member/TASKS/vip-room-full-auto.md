# go-member 派工: VIP 建群全自動化 + admin 開通工作流 e2e 確認（業主拍板 2026-08-20）

> 派工方: hermes-authz 主 agent ｜ 優先級: 最高 ｜ 業主明確要求: **全自動**（會員最快時間內開始使用服務, "AI 時代一切都是自動完成, 用戶很難等待"）

## 背景（業主兩項指示）

1. **開通流程現況**（無信用卡）: 業主收到款項 → **go-member admin 後台變更會員等級** →
   go-member 工作流應自動啟動後續設定與開通（建 VIP 頻道 → 邀請 → 通知）。
   **請確認這個觸發鏈端到端完整**（admin PATCH /users/:id 改 tier → 工作流跑 → 頻道/邀請/通知全部自動完成）。
2. **VIP 建群策略 = 全自動**（推翻先前 manual 註冊模式）: go-member 管理工作流帶動開通,
   不允許管理員手動建群後再註冊。會員開通要**最快**。

## 關鍵事實（已實測驗證, 2026-08-20）

- Telegram Bot API 10.x **已移除 createSupergroup / createNewGroup / createNewChannel**
  （iMac 實測全部 404 Not Found, getMe 正常 = token 有效, 非權限問題）。
- 現有 c591823 的 manual 註冊模式（管理員手動建群 + 系統註冊）**不再可接受**（業主要全自動）。

## 任務

### A. admin 開通觸發鏈 e2e 確認（先做, 5 分鐘級）
1. 確認 `admin PATCH /users/:id`（改 membershipTier）→ `ensureVipRoomAndNotify` 觸發鏈完整
   （含升 pro/platinum 建頻道、降級標 expired、通知）
2. 用一個測試 user（如 test2@goluck.local）走完整流程:
   admin 設 pro → 工作流跑 → 回報: 頻道建立/邀請連結/通知（Telegram+Email）各步驟證據
   （若頻道建立仍是 manual 註冊模式, 標明「待 B 全自動完成」, 但確認觸發鏈其它環節 OK）

### B. 全自動建群實作（主要工作, 業主硬需求）
評估並實作以下方案之一（**A1 優先**）:

**A1. MTProto user session（gramjs）— 真全自動**
- go-member 加 gramjs 依賴; 用**營運 Telegram 帳號**（非 bot）登入拿 session
- 流程: user session `createNewGroup(title, [botUsername])` → bot 進群 →
  `promoteChatMember`（bot 設 admin）→ 群組存 vip_rooms → `createChatInviteLink`（用 bot）→
  通知用戶（bot 私訊 + Email）
- ⚠️ 阻塞點: 需要營運帳號的 phone number + 一次性 2FA 登入（session 持久化）。
  **若需要帳號, 明確列出要業主提供什麼**（phone / 2FA 流程 / 是否可接受 MTProto 帳號風險）
- ⚠️ Telegram 對 automation 敏感: 節流 + 少量帳號 + 失敗重試, 避免風控

**A2. 預建群組池（fallback, 若 MTProto 不可行/業主不給帳號）**
- 管理員一次性預建 N 個空群組（含 bot admin）→ go-member 存「可用池」表
- 用戶升 tier → 分配一個群組（秒級）→ bot 邀請用戶 + 通知
- 半自動（預建需人工一次）, 但開通仍秒級; 標明這是 fallback

**判斷後選一個實作**; 若 A1 需帳號而 A2 可立即上線, 可先 A2 上線 + A1 待帳號後升級（標明路線圖）。

### C. e2e 交付（hermes-authz 對接）
- 完成後: 用測試 user 全流程驗證（admin 開通 → 全自動建群/分配 → 邀請連結 → 通知）
- 回報: commit hash + channel_id + invite_link + 通知證據（Telegram/Email log）
- 讓 hermes-authz 端能接: internal API GET /api/v1/internal/vip-room/:userId 回 channelId
  （已存在, 確認新流程後仍有效）

## 約束
- ❌ 不要改 hermes-authz repo
- ❌ 不要動 payment.service 人工對帳核心（只加觸發）
- ❌ 不要破壞既有 178 tests（新增測試）
- ✅ 全自動流程要 graceful（失敗可重試, admin 可看 last_error）
- ✅ MTProto session 是敏感資料: 存 .env/secret, 不 commit
- ✅ Telegram 風控: 節流 + 少帳號 + 記錄

## 交付
- commit + push kaecer68/go-member main + iMac pull + build + restart（若改了 server code）
- 回報: 方案選擇（A1/A2）+ commit + e2e 證據 + 阻塞（若需業主帳號）
