import { pgTable, uuid, varchar, boolean, timestamp, text, integer, pgEnum, index, uniqueIndex, jsonb } from "drizzle-orm/pg-core";
import { sql, isNull } from "drizzle-orm";

export const userRoleEnum = pgEnum("user_role", ["user", "admin"]);
export const membershipTierEnum = pgEnum("membership_tier", ["free", "basic", "pro", "platinum"]);
export const membershipStatusEnum = pgEnum("membership_status", ["active", "expired", "cancelled"]);
export const authProviderEnum = pgEnum("auth_provider", ["local", "google", "line", "telegram", "discord"]);
// 用戶帳號狀態(申請審核流程):
//   - pending: 已申請,等 admin 審核
//   - approved: 已通過,可登入
//   - rejected: 已拒絕,不可登入
//   - suspended: 已停用(可由 admin 重啟)
export const userStatusEnum = pgEnum("user_status", ["pending", "approved", "rejected", "suspended"]);

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: varchar("email", { length: 255 }).notNull(),
  passwordHash: varchar("password_hash", { length: 255 }),
  // 申請審核狀態(default 'approved' 向後相容既有 user)
  status: userStatusEnum("status").default("approved").notNull(),
  // 申請 metadata(申請流程收集的)
  organization: varchar("organization", { length: 200 }),
  useCase: text("use_case"),
  applicationText: text("application_text"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  approvedBy: uuid("approved_by").references((): any => users.id, { onDelete: "set null" }),
  rejectReason: text("reject_reason"),
  // 黑名單:banned user 不能登入/refresh/驗證 token
  banned: boolean("banned").default(false).notNull(),
  bannedAt: timestamp("banned_at", { withTimezone: true }),
  bannedBy: uuid("banned_by").references((): any => users.id, { onDelete: "set null" }),
  bannedReason: text("banned_reason"),
  // 7 天白銀體驗期:首次註冊自動獲得,期滿自動降 free
  trialEndsAt: timestamp("trial_ends_at", { withTimezone: true }),
  name: varchar("name", { length: 100 }),
  nickname: varchar("nickname", { length: 100 }),
  phone: varchar("phone", { length: 20 }),
  phoneVerified: boolean("phone_verified").default(false).notNull(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  birthDate: timestamp("birth_date", { withTimezone: true }),
  birthTime: varchar("birth_time", { length: 10 }),
  dst: boolean("dst").default(false).notNull(),
  gender: varchar("gender", { length: 20 }),
  religion: varchar("religion", { length: 50 }),
  googleConnected: boolean("google_connected").default(false).notNull(),
  lineConnected: boolean("line_connected").default(false).notNull(),
  devices: text("devices").array(),
  displayName: varchar("display_name", { length: 100 }),
  avatarUrl: varchar("avatar_url", { length: 500 }),
  verificationToken: uuid("verification_token"),
  verificationTokenExpires: timestamp("verification_token_expires", { withTimezone: true }),
  resetToken: uuid("reset_token"),
  resetTokenExpires: timestamp("reset_token_expires", { withTimezone: true }),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
  loginAttempts: integer("login_attempts").default(0).notNull(),
  role: userRoleEnum("role").default("user").notNull(),
  membershipTier: membershipTierEnum("membership_tier").default("free").notNull(),
  membershipExpiresAt: timestamp("membership_expires_at", { withTimezone: true }),
  // MCP 接入分級(僅 platinum 上的 add-on): none/basic/advanced/premium
  mcpPlan: varchar("mcp_plan", { length: 20 }).default("none").notNull(),
  mcpExpiresAt: timestamp("mcp_expires_at", { withTimezone: true }),
  provider: authProviderEnum("provider").default("local").notNull(),
  providerId: varchar("provider_id", { length: 255 }),
  locale: varchar("locale", { length: 10 }),
  timezone: varchar("timezone", { length: 50 }),
  personaWeights: text("persona_weights"),
  tonePreferences: text("tone_preferences"),
  blockedStyles: text("blocked_styles").array(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
}, (table) => [
  // email 唯一性只涵蓋未刪除的記錄:soft-delete 後 email 可重新註冊新帳號
  uniqueIndex("users_email_active_unique").on(table.email).where(isNull(table.deletedAt)),
  index("users_verification_token_idx").on(table.verificationToken),
  index("users_reset_token_idx").on(table.resetToken),
  index("users_provider_id_idx").on(table.providerId),
  index("users_deleted_at_idx").on(table.deletedAt),
  index("users_status_idx").on(table.status),
  index("users_status_created_at_idx").on(table.status, table.createdAt),
  index("users_banned_idx").on(table.banned),
]);

export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  refreshTokenHash: varchar("refresh_token_hash", { length: 255 }).notNull(),
  userAgent: varchar("user_agent", { length: 500 }),
  ipAddress: varchar("ip_address", { length: 45 }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("sessions_user_id_idx").on(table.userId),
  index("sessions_refresh_token_hash_idx").on(table.refreshTokenHash),
  index("sessions_expires_at_idx").on(table.expiresAt),
]);

export const roles = pgTable("roles", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: varchar("name", { length: 50 }).notNull().unique(),
  displayName: varchar("display_name", { length: 100 }).notNull(),
  description: text("description"),
  permissions: text("permissions").array().default([]).notNull(),
  isSystem: boolean("is_system").default(false).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const oauthClients = pgTable("oauth_clients", {
  id: uuid("id").primaryKey().defaultRandom(),
  clientId: varchar("client_id", { length: 100 }).notNull().unique(),
  clientSecretHash: varchar("client_secret_hash", { length: 255 }).notNull(),
  name: varchar("name", { length: 100 }).notNull(),
  redirectUris: text("redirect_uris").array().notNull(),
  scopes: text("scopes").array().default(["openid", "profile", "email"]).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const oauthAuthorizationCodes = pgTable("oauth_authorization_codes", {
  id: uuid("id").primaryKey().defaultRandom(),
  clientId: varchar("client_id", { length: 100 }).notNull(),
  userId: uuid("user_id").notNull(),
  codeHash: varchar("code_hash", { length: 255 }).notNull(),
  redirectUri: varchar("redirect_uri", { length: 500 }).notNull(),
  scopes: text("scopes").array().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  used: boolean("used").default(false).notNull(),
  // PKCE(RFC 7636,審計 P2-3):授權碼綁定 code_challenge,換 token 時驗證 code_verifier
  codeChallenge: varchar("code_challenge", { length: 255 }),
  codeChallengeMethod: varchar("code_challenge_method", { length: 10 }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("oauth_codes_code_hash_idx").on(table.codeHash),
  index("oauth_codes_client_id_idx").on(table.clientId),
  index("oauth_codes_user_id_idx").on(table.userId),
]);

export const religions = pgTable("religions", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: varchar("name", { length: 50 }).notNull().unique(),
  displayName: varchar("display_name", { length: 100 }).notNull(),
  description: text("description"),
  sortOrder: integer("sort_order").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const membershipTiers = pgTable("membership_tiers", {
  id: uuid("id").primaryKey().defaultRandom(),
  tierId: varchar("tier_id", { length: 50 }).notNull().unique(),
  name: varchar("name", { length: 100 }).notNull(),
  description: text("description"),
  discount: integer("discount").default(0).notNull(),
  discountDescription: text("discount_description"),
  commissionRate: integer("commission_rate").default(0).notNull(),
  commissionDescription: text("commission_description"),
  // 月費定價(NTD):free=0 / basic=300 / pro=600 / 1200 階層(名稱待定)預留
  // 1200 階層目前不建 tier,欄位先留
  price: integer("price").default(0).notNull(),
  // 對外顯示名(對外顯示用;code 仍是 tierId)
  displayName: varchar("display_name", { length: 50 }),
  sortOrder: integer("sort_order").default(0).notNull(),
  isActive: boolean("is_active").default(true).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type OauthClient = typeof oauthClients.$inferSelect;
export type NewOauthClient = typeof oauthClients.$inferInsert;
export type OauthAuthorizationCode = typeof oauthAuthorizationCodes.$inferSelect;
export type NewOauthAuthorizationCode = typeof oauthAuthorizationCodes.$inferInsert;
export type Religion = typeof religions.$inferSelect;
export type NewReligion = typeof religions.$inferInsert;
export type MembershipTier = typeof membershipTiers.$inferSelect;
export type NewMembershipTier = typeof membershipTiers.$inferInsert;

// ─────────────────────────────────────────────────────────────
// 金流訂單(NewebPay 藍新 MPG)
// ─────────────────────────────────────────────────────────────
export const orderStatusEnum = pgEnum("order_status", ["pending", "paid", "expired", "cancelled"]);

export const orders = pgTable("orders", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  merchantOrderNo: varchar("merchant_order_no", { length: 50 }).notNull().unique(), // 商家自訂訂單號
  tier: membershipTierEnum("tier").notNull(),          // 購買的會員等級
  // MCP 接入分級(platinum add-on): none/basic/advanced/premium
  mcpPlan: varchar("mcp_plan", { length: 20 }).default("none").notNull(),
  amount: integer("amount").notNull(),                 // 金額(NTD)
  cycle: varchar("cycle", { length: 20 }).default("monthly").notNull(), // monthly(30天)/quarterly(90天)/yearly(365天)
  paymentMethod: varchar("payment_method", { length: 30 }).default("bank_transfer").notNull(), // bank_transfer/line_pay/jkopay
  status: orderStatusEnum("status").default("pending").notNull(),
  // NewebPay 回調資料
  newebpayTradeNo: varchar("newebpay_trade_no", { length: 50 }), // 藍新交易號
  newebpayRespondCode: varchar("newebpay_respond_code", { length: 10 }), // 藍新回覆碼(00=成功)
  paidAt: timestamp("paid_at", { withTimezone: true }),
  // 付款後升級的會員期間
  tierExpiresAt: timestamp("tier_expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("orders_user_id_idx").on(table.userId),
  index("orders_merchant_order_no_idx").on(table.merchantOrderNo),
  index("orders_status_idx").on(table.status),
]);

export type Order = typeof orders.$inferSelect;
export type NewOrder = typeof orders.$inferInsert;

// ─────────────────────────────────────────────────────────────
// 系統設定(key-value;收款/客服資訊由業主在 admin 後台填寫)
// ─────────────────────────────────────────────────────────────
export const settings = pgTable("settings", {
  key: varchar("key", { length: 50 }).primaryKey(),
  value: text("value"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export type Setting = typeof settings.$inferSelect;


/**
 * Phase 0 — 多平台綁定表
 *
 * 一個 go-member user 可同時綁定多個社群平台(LINE / Telegram / Discord 等)。
 * 取代 users.provider 單一綁定(向後相容)。
 *
 *   - platform: line | telegram | discord(白名單;client 端驗證)
 *   - platform_user_id: 該平台上的 user id(Telegram 數字 / Discord 雪花 ID / LINE userId)
 *   - UNIQUE(platform, platform_user_id): 同一個平台帳號只能綁定一個 go-member user
 *
 * 注意:users.provider / users.providerId 保留作「登入主平台」,綁定(登入以外的
 *       識別用平台)走 user_platforms。
 */
export const userPlatforms = pgTable("user_platforms", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references((): any => users.id, { onDelete: "cascade" }),
  platform: varchar("platform", { length: 20 }).notNull(),
  platformUserId: varchar("platform_user_id", { length: 255 }).notNull(),
  displayName: varchar("display_name", { length: 100 }),
  linkedAt: timestamp("linked_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // 同一平台同一 user id 只能綁一個 go-member 帳號
  uniquePlatformUid: uniqueIndex("user_platforms_platform_uid_unique").on(t.platform, t.platformUserId),
  // 加速: 依 user 查已綁定平台
  userIdx: index("user_platforms_user_id_idx").on(t.userId),
}));

// ─────────────────────────────────────────────────────────────
// Telegram VIP 私人頻道(pro/platinum 權益;docs/vip-room.md)
//
// 每帳號一房(文件 §10:不支援多頻道,UNIQUE(user_id))。
//   - pending: 已排隊待建立(缺 bot token / telegram 綁定 / 建立中)
//   - active:  頻道已建立(有 channel_id + invite_link)
//   - expired: 會員到期/降級 → 頻道保留 30 天後由清理程序刪除(標記制,不即時真刪)
//   - closed:  已關閉(清理程序執行後)
// ─────────────────────────────────────────────────────────────
export const vipRoomStatusEnum = pgEnum("vip_room_status", ["pending", "active", "suspended", "expired", "closed"]);

// VIP 頻道平台(telegram / discord;2026-08-20 業主指示雙平台)
export const vipPlatformEnum = pgEnum("vip_platform", ["telegram", "discord"]);

export const vipRooms = pgTable("vip_rooms", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").notNull().references((): any => users.id, { onDelete: "cascade" }),
  // 建立當下的 tier(pro=黃金 / platinum=尊榮)
  tier: membershipTierEnum("tier").notNull(),
  // 頻道平台(telegram / discord;hermes-authz 依 platform 判定 chat.vip.room)
  platform: vipPlatformEnum("platform").default("telegram").notNull(),
  // 頻道 id(Telegram chat id / Discord channel id;hermes-authz VIP_CHAT_IDS 用)
  channelId: varchar("channel_id", { length: 100 }),
  inviteLink: text("invite_link"),
  status: vipRoomStatusEnum("status").default("pending").notNull(),
  // 通知(Telegram 私訊 + Email)已發送時間
  notifySentAt: timestamp("notify_sent_at", { withTimezone: true }),
  // 最近一次失敗原因(供 admin 排障;成功時清空)
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // 每帳號一房
  userIdx: uniqueIndex("vip_rooms_user_id_unique").on(t.userId),
  statusIdx: index("vip_rooms_status_idx").on(t.status),
  platformIdx: index("vip_rooms_platform_idx").on(t.platform),
}));

export type VipRoom = typeof vipRooms.$inferSelect;
export type NewVipRoom = typeof vipRooms.$inferInsert;

// ─────────────────────────────────────────────────────────────
// VIP 預建群組池(全自動開通方案 A2;docs/vip-room.md §2.1-A2)
//
// Telegram Bot API 10.x 已移除 createSupergroup/createNewGroup/createNewChannel,
// bot 無法自動建群。全自動策略改為「預建群組池」:
//   1. 管理員一次性在 Telegram App 預建 N 個私人群組 + 把 bot 加入並設為 admin
//   2. 用 admin API POST /api/v1/admin/vip-rooms/pool 註冊進池(系統驗證 bot 是 admin)
//   3. 會員升 pro/platinum → ensureVipRoom 秒級從池分配一組 → createChatInviteLink → 通知
//
// 池狀態:
//   - available: 可用(待分配)
//   - assigned:  已分配給某 user(vip_rooms 對應 active)
//   - disabled:  管理員停用(移除出池)
// ─────────────────────────────────────────────────────────────
export const vipRoomPoolStatusEnum = pgEnum("vip_room_pool_status", ["available", "assigned", "disabled"]);

export const vipRoomPool = pgTable("vip_room_pool", {
  id: uuid("id").primaryKey().defaultRandom(),
  // 平台(telegram / discord;不同平台可用同格式 channel id,故 UNIQUE(platform, channel_id))
  platform: vipPlatformEnum("platform").default("telegram").notNull(),
  // 頻道/群組 id(Telegram 負數如 -1001234567890;Discord 雪花 ID 如 123456789012345678)
  channelId: varchar("channel_id", { length: 100 }).notNull(),
  // 群組標題(註冊時從 bot API 取得,供 admin 辨識)
  title: varchar("title", { length: 128 }),
  status: vipRoomPoolStatusEnum("status").default("available").notNull(),
  // 分配給哪個 user(解除時 set null)
  assignedTo: uuid("assigned_to").references((): any => users.id, { onDelete: "set null" }),
  assignedAt: timestamp("assigned_at", { withTimezone: true }),
  // 最近一次錯誤(註冊/分配失敗時;成功時清空)
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // (platform, channel_id) 唯一:不同平台可能同 id 格式(取代單獨 channel_id unique)
  uniquePlatformChannel: uniqueIndex("vip_room_pool_platform_channel_id_unique").on(t.platform, t.channelId),
  statusIdx: index("vip_room_pool_status_idx").on(t.status),
  // 加速: 依平台找可用群組(ensureVipRoom 分配)
  platformStatusIdx: index("vip_room_pool_platform_status_idx").on(t.platform, t.status),
}));

export type VipRoomPool = typeof vipRoomPool.$inferSelect;
export type NewVipRoomPool = typeof vipRoomPool.$inferInsert;


// ==========================================================================
// Brand assets — 公開層 logo 管理(Track B-1)
// 一次只允許一筆 isActive=true(partial unique index WHERE is_active = true)
// uploadedBy 先用 text 不 FK users:admin worker 接手上傳功能時再決定是否 FK
// ==========================================================================
export const brandAssets = pgTable("brand_assets", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  // 實體檔案路徑(如 uploads/logos/xxx.png)
  filePath: text("file_path").notNull(),
  // 公開可存取的 URL(如 /public/uploads/logos/xxx.png)
  publicUrl: text("public_url").notNull(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  width: integer("width"),
  height: integer("height"),
  isActive: boolean("is_active").default(false).notNull(),
  // ★ 先 text 不 FK(admin worker 接手時再決定是否 FK users)
  uploadedBy: text("uploaded_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // 一次只允許一筆 active(partial unique index);slug 已由 .unique() 產生 unique constraint
  activeUnique: uniqueIndex("brand_assets_active_unique").on(t.isActive).where(sql`${t.isActive} = true`),
}));

export type BrandAsset = typeof brandAssets.$inferSelect;
export type NewBrandAsset = typeof brandAssets.$inferInsert;

// ─────────────────────────────────────────────────────────────
// 管理操作審計日誌(審計 P2-12):記錄誰在何時改了什麼
// ─────────────────────────────────────────────────────────────
export const adminAuditLogs = pgTable("admin_audit_logs", {
  id: uuid("id").defaultRandom().primaryKey(),
  actorUserId: uuid("actor_user_id"),
  actorEmail: varchar("actor_email", { length: 255 }),
  action: varchar("action", { length: 100 }).notNull(),
  targetType: varchar("target_type", { length: 50 }),
  targetId: varchar("target_id", { length: 255 }),
  beforeData: jsonb("before_data"),
  afterData: jsonb("after_data"),
  ipAddress: varchar("ip_address", { length: 45 }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  actionIdx: index("admin_audit_logs_action_idx").on(t.action),
  targetIdx: index("admin_audit_logs_target_idx").on(t.targetType, t.targetId),
  createdIdx: index("admin_audit_logs_created_idx").on(t.createdAt),
}));

export type AdminAuditLog = typeof adminAuditLogs.$inferSelect;
export type NewAdminAuditLog = typeof adminAuditLogs.$inferInsert;

// ─────────────────────────────────────────────────────────────
// 到期提醒寄送記錄(節點制)
// 到期前 14 / 7 / 3 / 1 天各寄一封;unique(userId, milestoneDays) 去重,
// 避免每日掃描(每 6h)重複寄出同一節點的提醒信。
// ─────────────────────────────────────────────────────────────
export const expiryReminders = pgTable("expiry_reminders", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  milestoneDays: integer("milestone_days").notNull(), // 14 | 7 | 3 | 1(到期前 N 天)
  sentAt: timestamp("sent_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // 同一用戶同一節點只寄一次
  userMilestoneUnique: uniqueIndex("expiry_reminders_user_milestone_unique").on(t.userId, t.milestoneDays),
}));

export type ExpiryReminder = typeof expiryReminders.$inferSelect;
export type NewExpiryReminder = typeof expiryReminders.$inferInsert;
