# go-member 派工: A1 MTProto 全自動建群 (業主已提供帳號, 2026-08-20)

## 背景
A2 預建群組池已上線（b7fd780 + 3f73124, telegram 3 + discord 3）。
業主決定做 A1: MTProto user session 全自動建群（免預建）, 之後可自動補池。

## 已提供資訊（.env 已填, MacBook + iMac 都同步）
- TG_API_ID=35418343
- TG_API_HASH=a7515194660dd73f03eaf7c19ab3158e
- TG_SESSION_PHONE=+886988255488（業主主帳號, 先跑通, 之後換專用號）
- 無 2FA（或未知, 測試時處理）

## 任務

### 1. 裝 gramjs
- `npm i gramjs`（或 tsx 相容方案, 你判斷 — 需支援 TypeScript + ESM/CJS 混用）
- 確認 build 不破

### 2. mtproto-bot.service.ts（新, 或併入 telegram-bot.service）
- `mtprotoLogin()`: gramjs StringSession 登入（驗證碼流程）
  - 第一次跑: 印出 phone code request → **需要驗證碼** → 程式設計成「讀環境變數 TG_LOGIN_CODE 或 CLI 參數」
    （agent 會向業主/主 agent 要 code, 拿到後重跑）
  - 成功後存 session 字串到 .env: TG_SESSION_STRING（**不 commit**, 加進 .env.example 註解即可）
- `mtprotoCreateGroup(title)`: 用 session 建群
  - client.createNewGroup(title, []) → 得 chat id
  - client.inviteToGroup / 或 bot token 加 bot 進群（用 bot API addChatMember — bot 進群需要群內有人邀請; 可用 owner 帳號 invite bot username 進群: client.addChatParticipants）
  - bot 設 admin: client.promoteChatMember（owner 帳號操作）
  - 回傳: channelId（負數 chat id, 前面加 -100 前綴? gramjs createNewGroup 回 chat id; supergroup 需 migrate — 你判斷正規流程: createNewGroup → migrateToSupergroup 或直接 createSupergroup(MTProto 有此方法)）
- `mtprotoCreateInviteLink(chatId)`: 用 bot API createChatInviteLink（bot 已是 admin）或 MTProto exportChatInvite
- 安全: session 只存 .env（gitignored）, 節流（建群間隔 > 10s）, 失敗 graceful + lastError

### 3. 整合進 vip-room.service
- `autoProvisionPool(platform='telegram', count=1)`: 用 MTProto 建群 → bot admin → invite link 驗證
  → 自動 addPoolGroup 入池（available）
- ensureVipRoom 分配邏輯: 池空時, 若 MTProto 可用 → 自動補建（不再 pending 等人）; MTProto 不可用 → 維持 pending
- admin API: POST /api/v1/admin/vip-rooms/pool/auto-provision {platform, count}（管理員手動觸發補池）
- 與 A2 並存: 預建池優先, 池空自動補

### 4. 測試 + e2e
- 單元測試（mock gramjs）
- **真實 e2e（重要）**: 實際跑 mtprotoLogin（驗證碼向主 agent 要）→ 建一個測試群組 → 驗證:
  - 群組建立成功（chat id 負數）
  - bot 在群內且是 admin
  - invite link 產生成功
  - 自動入池 available
  - 回報: chat id + invite link + 群組名稱
- 測試群組用完後可保留或清理（建議保留一個當 demo, 其餘清理）

## 約束
- ❌ 不要改 hermes-authz
- ❌ session 字串 / phone 不 commit（.env gitignored）
- ✅ Telegram 風控: 建群間隔節流、失敗重試指數退避、記錄
- ✅ 不要動 A2 既有池邏輯（回歸測試過）
- ⚠️ 驗證碼流程: 需要時**主動回報主 agent**（agent_message）要 code, 不要卡住

## 交付
- commit + push kaecer68/go-member main（MacBook ~/workspace/go-member 是開發環境）
- iMac ~/workspace/go-member pull + build + restart（若 server code 變）
- 回報: gramjs 實作清單 + 登入結果 + e2e 證據（chat id / invite / 入池）
