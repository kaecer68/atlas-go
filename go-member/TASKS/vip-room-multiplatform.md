# go-member 派工: VIP room 池多平台化（Telegram + Discord, 業主 2026-08-20 指示）

## 背景
A2 預建群組池已上線（b7fd780, Telegram 專屬）。業主指示:
**telegram / discord 各預先建立 3 個私人群組** — 兩個平台都做 VIP 私人頻道。

目前缺口:
- vip_room_pool / vip_rooms 表**無 platform 欄位**（channel_id 隱含 telegram）
- 無 discord bot 整合（vip-room.service / telegram-bot.service 都無 discord）

## 任務

### 1. Schema 多平台化
- vip_room_pool: 加 `platform` enum ('telegram','discord')（default 'telegram'）
- vip_rooms: 加 `platform` enum（同）
- UNIQUE 調整: (platform, channel_id) 取代 channel_id unique（不同平台可能同 id 格式風險）
- migration 0018

### 2. discord-bot.service.ts（新）
- .env 加 DISCORD_BOT_TOKEN（hermes .env 同值: ATLAS-GO bot, 見 ~/.hermes/.env DISCORD_BOT_TOKEN）
- 功能（業主預建群組模式, 同 telegram A2）:
  - getChannelInfo(channelId): 驗證 bot 在該 server + 頻道存在
  - createChannelInvite(channelId): Discord API POST /channels/{id}/invites
    （需 bot 有 Create Instant Invite 權限; 無權限 → 明確錯誤 + lastError）
  - sendDm(userDiscordId, text): bot 私訊通知
- ⚠️ Discord 私有 server 的 channel 邀請: bot 需在該 server; 業主建「私人群組」
  = 私有 server + 私人 channel; bot 加 server 需授權

### 3. 池服務多平台
- addPoolGroup 支援 platform 參數（驗證對應 bot 有權限）
- ensureVipRoom: 依 user 綁定平台挑池（先 telegram 後 discord, 或依 vip_rooms 既有 room 的 platform）
- 池 API: POST /api/v1/admin/vip-rooms/pool 加 platform 欄位
- internal API: GET /api/v1/internal/vip-room/:userId?platform=telegram|discord（filter; 缺省回第一筆）
  → hermes-authz 依 platform 查詢（她會傳 platform）

### 4. 通知
- discord DM + Email（telegram 通知邏輯保留）

### 5. 測試
- 新增 discord pool 單元/整合測試（mock discord API）; 既有 198 tests 不減

## 驗證
1. npm run build + typecheck + 全部 tests 綠
2. 手動驗證（若 discord bot token 可用）: 用既有 discord server/channel 註冊一筆池測試
   （hermes 的 Discord bot 已連線 ATLAS-GO#2594 — 見 gateway.log）
3. 回報: commit + 平台欄位實作 + discord 驗證證據

## 約束
- ❌ 不要改 hermes-authz repo（她會自己對接: get_vip_room 加 platform 參數 + gateway 判定擴 discord）
- ❌ 不要動 telegram 既有流程（回歸測試要過）
- ✅ graceful + lastError（池缺/權限不足可重試）

## 交付
- push kaecer68/go-member main + iMac pull + build + restart
- 回報: commit hash + discord 實作清單 + 驗證證據 + 阻塞
