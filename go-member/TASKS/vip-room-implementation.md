# go-member 派工: Telegram VIP 私人頻道實作 + e2e（C/D 需求）

> 派工日期: 2026-08-20 ｜ 派工方: hermes-authz 主 agent ｜ 優先級: 高
> 對應文件: `go-member/docs/vip-room.md`（v0.2 流程定義）＋ `go-member/docs/data-permission-matrix.md` §2.2

## 背景

hermes 商業化（hermes-authz plugin）的黃金/尊榮會員（pro/platinum）權益 =
**Telegram VIP 私人頻道**（個人專屬頻道 + bot，不是 1:1 私訊）。
hermes-authz 端判定已就緒（VIP_CHAT_IDS 白名單 + chat.vip.room 權限 + telegram 綁定）。
缺的是 **go-member 端 VIP room 生命週期實作** — 目前完全沒有 Telegram 整合。

## e2e 目標流程（收費 → 開通 → 開 room → 通知 → 進 VIP）

```
1. 收費: 用戶付款（第一階段人工對帳 LINE Pay/街口/銀行轉帳 — payment.service 已有）;
         或管理者後台直接開通（admin.ts 已有改 tier/expiresAt）
2. 管理者開通: admin 把 user 設 tier=pro/platinum + membershipExpiresAt
3. 開 room: 系統偵測到 tier 升級 → 用 Telegram Bot API 建立私人頻道:
           createSupergroup → 設 bot 為 admin → createInviteLink
           頻道資訊存 DB（vip_rooms 表或 user_platforms: platform=telegram）
4. 用戶收到個人通知: Telegram 私訊（頻道邀請連結）+ Email
5. 進 VIP: 用戶點邀請加入頻道 → hermes-authz 以 VIP_CHAT_IDS 判定 → 驗證 chat.vip.room
          （Telegram user 綁定 go-member: user_platforms platform=telegram）
```

## 現況（已實作, 不要重做）

| 項目 | 位置 | 狀態 |
|---|---|---|
| user_platforms 表（line/telegram/discord 綁定）| src/db/schema.ts + repositories/user-platform.repository.ts | ✅ |
| platforms.ts 綁定/解綁 API | src/routes/platforms.ts | ✅ |
| admin.ts 管理員改 tier/expiresAt/封鎖 | src/routes/admin.ts | ✅ |
| payment.service.ts 人工對帳 applyPaidTier + TIER_PRICE | src/services/payment.service.ts | ✅ |
| email.service.ts（含到期提醒 sendMembershipExpiryReminder）| src/services/email.service.ts | ✅ |
| expiry-reminder.service.ts 每日掃描 | src/services/expiry-reminder.service.ts | ✅ |
| quota.service.ts MCP/CHAT 配額 | src/services/quota.service.ts | ✅ |
| tier-permissions.service.ts（tierPermissionsService）| src/services/tier-permissions.service.ts | ✅ |
| vip-room.md 流程文件（§2.1 開通流程定義）| docs/vip-room.md | ✅ 文件, 未實作 |

## 缺口（要實作的）

1. **Telegram Bot 整合**: go-member 新增 TELEGRAM_BOT_TOKEN（.env, 從 hermes .env 同值或
   獨立 atlas-bot token — 需確認用哪個 bot）+ Telegram Bot API client
   （node-telegram-bot-api 或輕量 fetch 封裝, 依 package.json 現況決定）
2. **vip-room.service.ts**: 
   - ensureVipRoom(userId): tier 升 pro/platinum → 建頻道（createSupergroup→admin→inviteLink）
   - 頻道記錄: 新表 vip_rooms(user_id, channel_id, invite_link, status, created_at)
     （或複用 user_platforms — 你判斷哪個乾淨）
   - notifyVipRoomReady(userId): Telegram 私訊 + Email 通知（含邀請連結）
   - tier 過期/降級 → 通知 + 頻道清理（可先用標記, 真刪除小心）
3. **觸發點**: tier 變更時（applyPaidTier 成功 / admin 改 tier）→ 非同步觸發 ensureVipRoom
   （事件或 await, 你判斷; 但 admin 改 tier 的 route 必須 hook）
4. **查詢 API**: GET /api/v1/internal/vip-room/:userId（hermes-authz 或其他服務查頻道 id,
   填 VIP_CHAT_IDS 用）— 內網路由（同 quota 的 /internal 模式）

## 約束（紅線）

- ❌ 不要改 hermes-authz repo（VIP_CHAT_IDS 填值由主 agent 做）
- ❌ 不要動 payment.service 既有人工對帳流程（只加觸發 hook）
- ❌ 不要改 contracts/proto/member.proto（除非 gRPC 需要新 method — 若要改, 先通知主 agent）
- ✅ Telegram Bot API 失敗要 graceful（log + 不崩潰; 用戶下次登入/管理員可重試）
- ✅ 遵守 repo 既有風格（drizzle schema、fastify routes、services 分層）

## 驗證標準

1. `npm run build` 通過（TypeScript 編譯）
2. 單元/整合測試（vitest, 既有測試跑綠）
3. e2e 實測（iMac）: 
   - admin 開通一個測試 user 為 pro（含 telegram 綁定）
   - 系統自動建 Telegram 私人頻道 + 邀請連結
   - 用戶（你或測試 bot）收到 Telegram 私訊通知
   - 回報: channel_id + invite_link + 通知已發證明
4. 若 Telegram bot token 不可用（審查中）→ 至少完成 1-3 的程式 + 用 mock/記錄證明,
   並明確標註「待 bot token」的步驟

## 交付

- commit + push 到 kaecer68/go-member main（MacBook ~/workspace/go-member 或 iMac ~/workspace/go-member,
  以你工作位置決定; 但必須 push + iMac pull 同步）
- 回報: commit hash + 實作清單 + e2e 結果（channel_id/invite_link/通知證明）
- 若有阻塞（bot token、權限、審查）→ 明確回報, 不要卡住
