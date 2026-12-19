import { and, eq } from "drizzle-orm";
import { db } from "../db/index";
import { users, userPlatforms, vipRooms, vipRoomPool, type VipRoom, type VipRoomPool } from "../db/schema";
import { env } from "../config";
import { Errors } from "../utils/errors";
import { settingsService } from "./settings.service";
import {
  isVipTelegramBotConfigured,
  vipTelegramToken,
  telegramPromoteSelf,
  telegramCreateInviteLink,
  telegramSendMessage,
  telegramGetChatMember,
  telegramGetMe,
  telegramGetChat,
} from "./telegram-bot.service";
import {
  isMtprotoConfigured,
  hasMtprotoSession,
  mtprotoCreateGroup,
} from "./mtproto-bot.service";
import {
  isDiscordBotConfigured,
  discordGetChannelInfo,
  discordCreateChannelInvite,
  discordSendDm,
} from "./discord-bot.service";
import { sendVipRoomReadyEmail, sendVipRoomExpiredEmail } from "./email.service";

// ─────────────────────────────────────────────────────────────
// VIP 私人頻道生命週期(docs/vip-room.md §2.1 / TASKS/vip-room-implementation.md)
//
// 流程(全自動方案 A2 — 預建群組池,2026-08-20 業主拍板):
//   tier 升 pro/platinum → ensureVipRoom(從池分配群組 → createInviteLink)
//       → notifyVipRoomReady(Telegram 私訊 + Email)
//   tier 到期/降級 → mark expired(保留 30 天,標記制,不即時真刪)
//
// 背景: Telegram Bot API 10.x 已移除 createSupergroup/createNewGroup/createNewChannel
//       (實測 404),bot 無法自動建群 → 改為「管理員一次性預建群組池」:
//       1. 管理員在 Telegram App 預建 N 個私人群組 + bot 設為 admin
//       2. admin API POST /api/v1/admin/vip-rooms/pool 註冊進池(驗證 bot admin)
//       3. 會員升 tier → 秒級從池分配 + createChatInviteLink + 通知(全自動)
//
// 原則:
//   - 所有 Telegram Bot API 失敗都 graceful(log + lastError,不 throw 打掛呼叫端)
//   - 缺 TELEGRAM_BOT_TOKEN / 缺 telegram 綁定 → pending 記錄,之後可重試
//   - 池耗盡 → pending + lastError(admin 補群組後可重試)
//   - 每帳號一房(UNIQUE user_id;文件 §10)
//   - manual 註冊模式(registerVipRoomChannel)保留為緊急 fallback,不再作為主流程
// ─────────────────────────────────────────────────────────────

export const VIP_TIERS = new Set(["pro", "platinum"]);

/** VIP 頻道平台(2026-08-20 業主指示 telegram/discord 雙平台) */
export type VipPlatform = "telegram" | "discord";

const TIER_LABEL: Record<string, string> = { pro: "黃金會員", platinum: "尊榮會員" };

/** VIP 房 bot token（未設 VIP_TELEGRAM_BOT_TOKEN 時＝公開窗口 token）*/
const VT = (): string => vipTelegramToken();

export function isVipTier(tier: string): boolean {
  return VIP_TIERS.has(tier);
}

export interface EnsureVipRoomResult {
  ok: boolean;
  room?: VipRoom;
  skipped?: boolean;
  reason?: string;
}

export interface NotifyResult {
  ok: boolean;
  telegramSent?: boolean;
  discordSent?: boolean;
  emailSent?: boolean;
  error?: string;
}

/** 依 userId 查 vip_rooms(供內部查詢 API / admin 用;platform 可選過濾) */
export async function getVipRoomByUserId(
  userId: string,
  platform?: VipPlatform
): Promise<VipRoom | undefined> {
  const conds = [eq(vipRooms.userId, userId)];
  if (platform) conds.push(eq(vipRooms.platform, platform));
  const rows = await db
    .select()
    .from(vipRooms)
    .where(and(...conds))
    .orderBy(vipRooms.createdAt)
    .limit(1);
  return rows[0];
}

/**
 * 依 channel_id 反查 vip_rooms(2026-08-24 H1 根治, hermes-authz fail-closed 用)。
 *
 * 用途: hermes-authz 收到 telegram/discord 訊息時,若 sender 不是 room owner,
 * 用頻道 id 反查「此頻道是否為 VIP room」→ 是則一律走 VIP 閘(需 chat.vip.room),
 * 不再 fallback 社群判定(basic 才不會在他人 VIP 頻道發言)。
 * platform 可選過濾(不同平台可能同 id 格式;hermes-authz 依 event platform 帶入)。
 */
export async function getVipRoomByChannel(
  channelId: string,
  platform?: VipPlatform
): Promise<VipRoom | undefined> {
  const conds = [eq(vipRooms.channelId, channelId)];
  if (platform) conds.push(eq(vipRooms.platform, platform));
  const rows = await db
    .select()
    .from(vipRooms)
    .where(and(...conds))
    .orderBy(vipRooms.createdAt)
    .limit(1);
  return rows[0];
}

async function getTelegramPlatformUserId(userId: string): Promise<string | undefined> {
  const rows = await db
    .select({ platformUserId: userPlatforms.platformUserId })
    .from(userPlatforms)
    .where(and(eq(userPlatforms.userId, userId), eq(userPlatforms.platform, "telegram")))
    .limit(1);
  return rows[0]?.platformUserId;
}

async function getDiscordPlatformUserId(userId: string): Promise<string | undefined> {
  const rows = await db
    .select({ platformUserId: userPlatforms.platformUserId })
    .from(userPlatforms)
    .where(and(eq(userPlatforms.userId, userId), eq(userPlatforms.platform, "discord")))
    .limit(1);
  return rows[0]?.platformUserId;
}

/**
 * 決定這個 user 的 VIP 頻道平台:
 *   1. 已有 room(含 pending/expired)→ 沿用其 platform(force 重試同一平台)
 *   2. 無 room → 依綁定:先 telegram 後 discord
 *   3. 無任何綁定 → undefined(呼叫端記 pending)
 */
async function resolveRoomPlatform(
  userId: string,
  existing?: VipRoom
): Promise<VipPlatform | undefined> {
  if (existing?.platform) return existing.platform;
  const [tg, dc] = await Promise.all([
    getTelegramPlatformUserId(userId),
    getDiscordPlatformUserId(userId),
  ]);
  if (tg) return "telegram";
  if (dc) return "discord";
  return undefined;
}

function roomTitle(user: { displayName: string | null; email: string; id: string }): string {
  const who = user.displayName || user.email || user.id.slice(0, 8);
  const prefix = env.VIP_ROOM_CHANNEL_TITLE_PREFIX || "VIP 私人頻道";
  return `${prefix} - ${who}`.slice(0, 128); // Telegram title 上限 128
}

async function upsertRoom(
  userId: string,
  patch: Partial<typeof vipRooms.$inferInsert>
): Promise<VipRoom> {
  const existing = await getVipRoomByUserId(userId);
  if (existing) {
    const [updated] = await db
      .update(vipRooms)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(vipRooms.id, existing.id))
      .returning();
    return updated;
  }
  const [inserted] = await db
    .insert(vipRooms)
    .values({ userId, tier: "pro" as any, status: "pending", ...patch } as any)
    .returning();
  return inserted;
}

// ─────────────────────────────────────────────────────────────
// 預建群組池(vip_room_pool)管理
// ─────────────────────────────────────────────────────────────

export interface PoolStats {
  total: number;
  available: number;
  assigned: number;
  disabled: number;
}

/** 列出池內所有群組(admin 用;最新在前) */
export async function listPoolGroups(): Promise<VipRoomPool[]> {
  return db.select().from(vipRoomPool).orderBy(vipRoomPool.createdAt);
}

/** 池統計(admin 用;available 低於 VIP_ROOM_POOL_MIN_WARN 時警示) */
export async function getPoolStats(): Promise<PoolStats> {
  const rows = await db.select().from(vipRoomPool);
  return {
    total: rows.length,
    available: rows.filter((r) => r.status === "available").length,
    assigned: rows.filter((r) => r.status === "assigned").length,
    disabled: rows.filter((r) => r.status === "disabled").length,
  };
}

/**
 * 註冊一個預建群組進池(管理員一次性動作;之後分配全自動)。
 *
 * platform: 'telegram' | 'discord'(預設 telegram)。
 * 驗證(全用真實 Bot API,依平台選對應 bot):
 *   telegram:
 *     1. getChat 確認群組存在 + 拿 title
 *     2. getChatMember 確認 bot 是 administrator/creator
 *     3. createChatInviteLink 確認 bot 有權限建邀請連結(無權限會 400)
 *   discord:
 *     1. GET /channels/{id} 確認 bot 在該 server + 頻道存在(不在 → 404)
 *     2. POST /channels/{id}/invites 確認 bot 有 Create Instant Invite 權限(無權限 403)
 *     3. 標題用頻道 name
 * 寫入池(available);註冊失敗 → 不寫池,回傳 reason(graceful)。
 */
export async function addPoolGroup(
  channelId: string,
  opts: { title?: string; skipVerification?: boolean; platform?: VipPlatform } = {}
): Promise<{ ok: boolean; group?: VipRoomPool; reason?: string }> {
  const platform: VipPlatform = opts.platform || "telegram";
  if (platform === "telegram" && !isVipTelegramBotConfigured()) {
    return { ok: false, reason: "TELEGRAM_BOT_TOKEN not configured" };
  }
  if (platform === "discord" && !isDiscordBotConfigured()) {
    return { ok: false, reason: "DISCORD_BOT_TOKEN not configured" };
  }

  // 重複註冊防呆(同平台同 channel)
  const existing = await db
    .select()
    .from(vipRoomPool)
    .where(and(eq(vipRoomPool.platform, platform), eq(vipRoomPool.channelId, channelId)))
    .limit(1);
  if (existing[0]) {
    return { ok: false, reason: `群組 ${channelId} 已在池中(status=${existing[0].status}, platform=${platform})` };
  }

  let title = opts.title || null;
  try {
    if (platform === "discord") {
      // 1. 驗證 bot 在該 server + 頻道存在(不在 → Discord 404)
      const channel = await discordGetChannelInfo(channelId);
      if (!opts.title) title = channel.name || null;
      // 2. 驗證建 invite 權限(無權限 403 → throw)
      if (!opts.skipVerification) {
        await discordCreateChannelInvite(channelId, { maxAgeSeconds: 60 });
      }
    } else {
      // 1. getChat(確認存在 + 拿標題)
      if (!opts.title) {
        const chat = await telegramGetChat(channelId, VT());
        title = chat.title || null;
      }
      // 2. bot 是否 admin(僅在 skipVerification 時跳過;測試用)
      if (!opts.skipVerification) {
        let botId: number | null = null;
        try {
          const me = await telegramGetMe(VT());
          botId = me.id;
        } catch { /* 拿不到 bot id → 由 createChatInviteLink 驗證 */ }
        const member = botId
          ? await telegramGetChatMember(channelId, botId, VT()).catch(() => null)
          : null;
        if (member && !["administrator", "creator"].includes(member.status)) {
          return { ok: false, reason: `bot 在群組 ${channelId} 不是 admin(現為 ${member.status});請先在 Telegram App 把 bot 設為管理員` };
        }
      }
      // 3. 驗證建 invite link 權限(無權限會 throw)
      await telegramCreateInviteLink(channelId, { name: "pool-verify" }, VT());
    }

    const [inserted] = await db
      .insert(vipRoomPool)
      .values({ channelId, title, status: "available", platform })
      .returning();
    console.log(`[vip-room-pool] added ${platform} group ${channelId} (${title || "?"}) to pool`);
    return { ok: true, group: inserted };
  } catch (e: any) {
    const msg = e?.message || String(e);
    return { ok: false, reason: `群組註冊失敗: ${msg}` };
  }
}

/** 停用池內群組(管理員;已分配的保持 assigned,只擋未來的分配) */
export async function disablePoolGroup(id: string): Promise<{ ok: boolean; reason?: string }> {
  const rows = await db.select().from(vipRoomPool).where(eq(vipRoomPool.id, id)).limit(1);
  if (!rows[0]) return { ok: false, reason: "pool group not found" };
  if (rows[0].status === "assigned") {
    return { ok: false, reason: "群組已分配給 user,不可停用(先解除分配或等待回收)" };
  }
  await db.update(vipRoomPool).set({ status: "disabled", updatedAt: new Date() }).where(eq(vipRoomPool.id, id));
  return { ok: true };
}

/** 重新啟用被停用的池內群組 */
export async function reEnablePoolGroup(id: string): Promise<{ ok: boolean; reason?: string }> {
  const rows = await db.select().from(vipRoomPool).where(eq(vipRoomPool.id, id)).limit(1);
  if (!rows[0]) return { ok: false, reason: "pool group not found" };
  if (rows[0].status !== "disabled") return { ok: false, reason: "群組不是 disabled 狀態" };
  await db.update(vipRoomPool).set({ status: "available", lastError: null, updatedAt: new Date() }).where(eq(vipRoomPool.id, id));
  return { ok: true };
}

// ─────────────────────────────────────────────────────────────
// MTProto 全自動建群入池(A1;TASKS/vip-room-mtproto.md)
//
// 用業主帳號的 MTProto user session 建群(免人工預建):
//   mtprotoCreateGroup(建群 + bot admin + invite link)→ addPoolGroup 入池(available)
// 與 A2 預建群組池並存:預建池優先;池空時 ensureVipRoom 會自動呼叫補建。
// ─────────────────────────────────────────────────────────────

export interface AutoProvisionResult {
  ok: boolean;
  platform: VipPlatform;
  requested: number;
  created: { channelId: string; title: string; inviteLink: string }[];
  failed: { reason: string }[];
  stats?: PoolStats;
}

/**
 * 用 MTProto 自動建群並入池(admin 手動觸發 / ensureVipRoom 池空自動補)。
 *
 * platform: 目前僅 telegram 支援(MTProto 是 Telegram 專用協定;discord 回 ok:false)。
 * count: 建群數量(節流:每群間隔 VIP_ROOM_MT_PROTO_INTERVAL_MS,預設 10s)。
 *
 * 流程(每群): mtprotoCreateGroup → addPoolGroup(驗證 bot admin + invite link)→ 入池 available。
 * 單群失敗 graceful(記 failed,繼續下一群),不會整個崩潰。
 */
/**
 * 釋放池內群組（2026-09-22）：把某會員佔用的預建群組還回池子。
 *
 * 為什麼需要：指派是單向的（assign 後沒有回收路徑），若會員被刪除/降級/開錯房，
 * 管理員無從把群組回收再給下一位會員使用。
 */
export async function releasePoolGroupForUser(
  userId: string
): Promise<{ ok: boolean; releasedChannelId?: string; reason?: string }> {
  const rows = await db
    .select()
    .from(vipRoomPool)
    .where(eq(vipRoomPool.assignedTo, userId))
    .limit(1);
  const row = rows[0];
  if (!row) {
    return { ok: false, reason: "此會員未佔用池內任何群組" };
  }
  await db
    .update(vipRoomPool)
    .set({ status: "available", assignedTo: null, assignedAt: null, updatedAt: new Date() })
    .where(eq(vipRoomPool.id, row.id));
  return { ok: true, releasedChannelId: row.channelId };
}

/**
 * VIP 房到期政策（2026-09-22）：會籍到期時要「暫停保留」還是「釋放回池」。
 * 來源優先序：settings 表 `vip_expiry_policy` → env `VIP_EXPIRY_POLICY` → 預設 `suspend`。
 *   - suspend：房間標 suspended，**保留池內群組指派** → 續訂可原房恢復
 *   - release：房間標 closed，**池內群組回到 available** → 續訂重新分配房間
 */
export async function getVipExpiryPolicy(): Promise<"suspend" | "release"> {
  let raw = "";
  try {
    raw = (await settingsService.get("vip_expiry_policy")) || "";
  } catch {
    raw = "";
  }
  if (!raw) raw = process.env.VIP_EXPIRY_POLICY || "suspend";
  return raw === "release" ? "release" : "suspend";
}

/** 暫停 VIP 房（保留池內群組指派；續訂可原房恢復） */
export async function suspendVipRoomForUser(
  userId: string,
  reason = "手動暫停"
): Promise<{ ok: boolean; room?: VipRoom; reason?: string }> {
  const room = await getVipRoomByUserId(userId);
  if (!room) {
    return { ok: false, reason: "該會員尚無 VIP 房記錄" };
  }
  const updated = await upsertRoom(userId, { status: "suspended", lastError: reason });
  return { ok: true, room: updated };
}

/** 釋放 VIP 房（池內群組回 available；房間標 closed） */
export async function releaseVipRoomForUser(
  userId: string,
  reason = "手動釋放"
): Promise<{ ok: boolean; releasedChannelId?: string; reason?: string }> {
  const released = await releasePoolGroupForUser(userId);
  const room = await getVipRoomByUserId(userId);
  if (room && room.status !== "closed") {
    await upsertRoom(userId, { status: "closed", lastError: reason });
  }
  return released;
}

export async function autoProvisionPool(
  platform: VipPlatform = "telegram",
  count = 1
): Promise<AutoProvisionResult> {
  if (platform !== "telegram") {
    return { ok: false, platform, requested: count, created: [], failed: [{ reason: `platform ${platform} 不支援 MTProto 自動建群(僅 telegram)` }] };
  }
  if (!isMtprotoConfigured()) {
    return { ok: false, platform, requested: count, created: [], failed: [{ reason: "TG_API_ID/TG_API_HASH/TG_SESSION_PHONE not configured" }] };
  }
  if (!hasMtprotoSession()) {
    return { ok: false, platform, requested: count, created: [], failed: [{ reason: "尚未 MTProto 登入(TG_SESSION_STRING 為空);請先跑 mtprotoLogin" }] };
  }

  const safeCount = Math.max(1, Math.min(count, 5)); // 單次最多 5 群(節流/風控)
  const created: AutoProvisionResult["created"] = [];
  const failed: AutoProvisionResult["failed"] = [];
  const titlePrefix = env.VIP_ROOM_CHANNEL_TITLE_PREFIX || "VIP 私人頻道";

  for (let i = 0; i < safeCount; i++) {
    const title = `${titlePrefix} 自動建群 ${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}-${i + 1}`.slice(0, 64);
    const result = await mtprotoCreateGroup(title);
    if (!result.ok) {
      failed.push({ reason: result.reason || "建群失敗" });
      console.warn(`[vip-room] autoProvisionPool: group ${i + 1}/${safeCount} failed: ${result.reason}`);
      continue;
    }
    const group = result.group;
    // 入池(addPoolGroup 會真實驗證 bot admin + invite link 權限)
    const pool = await addPoolGroup(group.chatId, { title: group.title, platform: "telegram" });
    if (!pool.ok) {
      failed.push({ reason: `群建好但入池失敗: ${pool.reason}` });
      console.warn(`[vip-room] autoProvisionPool: group ${group.chatId} created but pool add failed: ${pool.reason}`);
      continue;
    }
    created.push({ channelId: group.chatId, title: group.title, inviteLink: group.inviteLink });
    console.log(`[vip-room] autoProvisionPool: +${group.chatId} "${group.title}" (${created.length}/${safeCount})`);
  }

  const stats = await getPoolStats();
  return {
    ok: created.length > 0,
    platform,
    requested: safeCount,
    created,
    failed,
    stats,
  };
}

/** 池空時自動補建(ensureVipRoom 用):建 1 群入池;回傳是否成功補上 */
async function autoProvisionOne(platform: VipPlatform): Promise<boolean> {
  const result = await autoProvisionPool(platform, 1);
  return result.ok && result.created.length > 0;
}

/**
 * 從池分配一個群組給 user(全自動開通核心,platform 感知)。
 *
 *   1. 找一個該 platform 的 available 群組(優先最舊)
 *   2. 用對應平台 bot 建 invite link(30 天 TTL;discord max_age=30天)
 *   3. 池群組 → assigned(記 assigned_to/assigned_at)
 *   4. vip_rooms → active(記 platform/channel_id/invite_link)
 *
 * 失敗(池耗盡 / Bot API 錯誤)→ 回傳 ok:false + reason(呼叫端記 pending)。
 */
async function assignPoolRoom(
  userId: string,
  user: { membershipTier: string },
  platform: VipPlatform
): Promise<{ ok: boolean; room?: VipRoom; reason?: string }> {
  // 0. 優先重用該 user 已分配的群組(force 重試時保持 1:1,不重複消耗池)
  const alreadyAssigned = await db
    .select()
    .from(vipRoomPool)
    .where(and(
      eq(vipRoomPool.assignedTo, userId),
      eq(vipRoomPool.status, "assigned"),
      eq(vipRoomPool.platform, platform),
    ))
    .limit(1);

  // 1. 找 available 群組(沒有已分配的才消耗池)
  const available = alreadyAssigned[0]
    ? []
    : await db
        .select()
        .from(vipRoomPool)
        .where(and(eq(vipRoomPool.status, "available"), eq(vipRoomPool.platform, platform)))
        .orderBy(vipRoomPool.createdAt)
        .limit(1);

  if (!alreadyAssigned[0] && !available[0]) {
    return { ok: false, reason: `VIP 群組池無可用群組(platform=${platform};請管理員先在 ${platform === "telegram" ? "Telegram" : "Discord"} 預建群組並 POST /api/v1/admin/vip-rooms/pool 補池)` };
  }
  const poolGroup = alreadyAssigned[0] || available[0];

  try {
    // 2. 建 invite link(用真實 bot;bot 已是 admin 才能成功)
    const ttlDays = env.VIP_ROOM_INVITE_TTL_DAYS || 30;
    let inviteLink: string;
    if (platform === "discord") {
      inviteLink = await discordCreateChannelInvite(poolGroup.channelId, {
        maxAgeSeconds: ttlDays * 24 * 60 * 60,
      });
    } else {
      const link = await telegramCreateInviteLink(poolGroup.channelId, {
        name: `VIP invite (${user.membershipTier})`,
        expireDate: Math.floor(Date.now() / 1000) + ttlDays * 24 * 60 * 60,
      }, VT());
      inviteLink = link.invite_link;
    }

    // 3. 池群組 → assigned(重用時維持 assigned;新分配時樂觀並發,同時只有一個 available 被拿走)
    if (poolGroup.status !== "assigned") {
      const [updatedPool] = await db
        .update(vipRoomPool)
        .set({ status: "assigned", assignedTo: userId, assignedAt: new Date(), lastError: null, updatedAt: new Date() })
        .where(and(eq(vipRoomPool.id, poolGroup.id), eq(vipRoomPool.status, "available")))
        .returning();
      if (!updatedPool) {
        // 被並發拿走 → 遞迴重試一次
        return assignPoolRoom(userId, user, platform);
      }
    }

    // 4. vip_rooms → active
    const room = await upsertRoom(userId, {
      tier: user.membershipTier as any,
      platform,
      channelId: String(poolGroup.channelId),
      inviteLink,
      status: "active",
      lastError: null,
    });
    console.log(`[vip-room] room assigned for user=${userId}: platform=${platform} channel=${poolGroup.channelId} link=${inviteLink}`);
    return { ok: true, room };
  } catch (e: any) {
    const msg = e?.message || String(e);
    await db
      .update(vipRoomPool)
      .set({ lastError: msg, updatedAt: new Date() })
      .where(eq(vipRoomPool.id, poolGroup.id));
    console.error(`[vip-room] assign pool group failed for user=${userId}:`, msg);
    return { ok: false, reason: `分配群組失敗: ${msg}` };
  }
}

/**
 * 確保 user 有 VIP 私人頻道(全自動方案 A2 — 預建群組池,多平台):
 *   - 非 VIP tier → skipped
 *   - 已有 active room → 直接回傳(idempotent)
 *   - 平台解析: 已有 room 沿用其 platform;無 room 依綁定(先 telegram 後 discord)
 *   - 缺對應平台 bot token / 缺綁定 → pending 記錄(不崩潰)
 *   - 該平台池有可用群組 → 分配 + invite link,寫入 active room
 *   - 池耗盡 / Bot API 失敗 → pending + lastError(admin 補池後可重試)
 */
export async function ensureVipRoom(
  userId: string,
  opts: { force?: boolean; platform?: VipPlatform } = {}
): Promise<EnsureVipRoomResult> {
  const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const user = userRows[0];
  if (!user) {
    throw Errors.userNotFound();
  }
  if (!isVipTier(user.membershipTier)) {
    return { ok: false, skipped: true, reason: `tier=${user.membershipTier} 非 VIP tier` };
  }

  // 已建立 → idempotent 回傳(force 時重建)
  const existing = await getVipRoomByUserId(userId, opts.platform);
  if (existing && existing.status === "active" && existing.channelId && !opts.force) {
    return { ok: true, room: existing };
  }

  // 平台解析(force 重試沿用既有 room 平台;新開通依綁定 telegram→discord)
  const platform = opts.platform || (await resolveRoomPlatform(userId, existing));
  if (!platform) {
    const room = await upsertRoom(userId, {
      tier: user.membershipTier as any,
      status: "pending",
      lastError: "user 尚未綁定 telegram/discord 帳號 (user_platforms)",
    });
    console.warn(`[vip-room] ensureVipRoom(${userId}) skipped: no telegram/discord binding`);
    return { ok: false, room, reason: "no telegram/discord binding" };
  }

  // 缺對應平台 bot token → pending(管理員之後補 token 再重試)
  if (platform === "telegram" && !isVipTelegramBotConfigured()) {
    const room = await upsertRoom(userId, {
      tier: user.membershipTier as any,
      platform,
      status: "pending",
      lastError: "TELEGRAM_BOT_TOKEN not configured (vip room 待 bot token 提供)",
    });
    console.warn(`[vip-room] ensureVipRoom(${userId}) skipped: TELEGRAM_BOT_TOKEN not configured`);
    return { ok: false, room, reason: "TELEGRAM_BOT_TOKEN not configured" };
  }
  if (platform === "discord" && !isDiscordBotConfigured()) {
    const room = await upsertRoom(userId, {
      tier: user.membershipTier as any,
      platform,
      status: "pending",
      lastError: "DISCORD_BOT_TOKEN not configured (vip room 待 bot token 提供)",
    });
    console.warn(`[vip-room] ensureVipRoom(${userId}) skipped: DISCORD_BOT_TOKEN not configured`);
    return { ok: false, room, reason: "DISCORD_BOT_TOKEN not configured" };
  }

  // 缺該平台綁定 → pending(用戶綁定後可重試)
  const platformUserId =
    platform === "telegram" ? await getTelegramPlatformUserId(userId) : await getDiscordPlatformUserId(userId);
  if (!platformUserId) {
    const room = await upsertRoom(userId, {
      tier: user.membershipTier as any,
      platform,
      status: "pending",
      lastError: `user 尚未綁定 ${platform} 帳號 (user_platforms)`,
    });
    console.warn(`[vip-room] ensureVipRoom(${userId}) skipped: no ${platform} binding`);
    return { ok: false, room, reason: `no ${platform} binding` };
  }

  // ── 從預建群組池分配(全自動;不依賴 createSupergroup)──
  let assigned = await assignPoolRoom(userId, user, platform);
  if (!assigned.ok) {
    // A1:池空 → MTProto 可用 → 自動補建 1 群再重試(不再 pending 等人)
    const autoProvisionOn =
      platform === "telegram" &&
      env.VIP_ROOM_AUTO_PROVISION_ENABLED !== "false" &&
      isMtprotoConfigured() &&
      hasMtprotoSession();
    if (autoProvisionOn && /池無可用群組/.test(assigned.reason || "")) {
      console.log(`[vip-room] ensureVipRoom(${userId}) pool empty → auto-provision 1 telegram group`);
      const provisioned = await autoProvisionOne("telegram");
      if (provisioned) {
        assigned = await assignPoolRoom(userId, user, platform);
      }
    }
    if (!assigned.ok) {
      const room = await upsertRoom(userId, {
        tier: user.membershipTier as any,
        platform,
        status: "pending",
        lastError: assigned.reason || "分配群組失敗",
      });
      console.warn(`[vip-room] ensureVipRoom(${userId}) pending: ${assigned.reason}`);
      return { ok: false, room, reason: assigned.reason };
    }
  }

  return { ok: true, room: assigned.room };
}

/**
 * 註冊已存在的 Telegram 頻道為 VIP room(manual 模式,緊急 fallback)。
 *
 * 背景: Telegram Bot API 10.x(2026)已移除 createSupergroup/createNewGroup,
 *       bot 無法再自動建立群組。主流程已改為「預建群組池」全自動分配(A2);
 *       本函式保留給緊急情況:管理員手動建群後用 admin API POST /vip-room/channel 註冊。
 */
export async function registerVipRoomChannel(
  userId: string,
  channelId: string
): Promise<EnsureVipRoomResult> {
  const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const user = userRows[0];
  if (!user) {
    throw Errors.userNotFound();
  }
  if (!isVipTier(user.membershipTier)) {
    return { ok: false, skipped: true, reason: `tier=${user.membershipTier} 非 VIP tier` };
  }
  if (!isVipTelegramBotConfigured()) {
    return { ok: false, reason: "TELEGRAM_BOT_TOKEN not configured" };
  }

  try {
    // 驗證 bot 在該頻道是 admin(非 admin 時 createChatInviteLink 會失敗)
    let botId: number | null = null;
    try {
      const me = await telegramGetMe(VT());
      botId = me.id;
    } catch { /* 拿不到 bot id → 略過事前驗證,由 createChatInviteLink 驗證權限 */ }
    const member = botId
      ? await telegramGetChatMember(channelId, botId, VT()).catch(() => null)
      : null;
    if (member && !["administrator", "creator"].includes(member.status)) {
      const room = await upsertRoom(userId, {
        tier: user.membershipTier as any,
        status: "pending",
        lastError: `bot 在頻道 ${channelId} 不是 admin(現為 ${member.status}),請先將 bot 設為管理員`,
      });
      return { ok: false, room, reason: `bot not admin in ${channelId}` };
    }

    // 保險: promoteSelf(bot 已是 admin 時忽略)
    await telegramPromoteSelf(channelId, VT());

    // 建立 invite link
    const ttlDays = env.VIP_ROOM_INVITE_TTL_DAYS || 30;
    const link = await telegramCreateInviteLink(channelId, {
      name: `${roomTitle(user)} invite`,
      expireDate: Math.floor(Date.now() / 1000) + ttlDays * 24 * 60 * 60,
    }, VT());

    const room = await upsertRoom(userId, {
      tier: user.membershipTier as any,
      channelId: String(channelId),
      inviteLink: link.invite_link,
      status: "active",
      lastError: null,
    });
    console.log(`[vip-room] channel registered for ${user.email}: channel=${channelId} link=${link.invite_link}`);
    return { ok: true, room };
  } catch (e: any) {
    const msg = e?.message || String(e);
    await upsertRoom(userId, {
      tier: user.membershipTier as any,
      status: "pending",
      lastError: `註冊頻道失敗: ${msg}`,
    });
    console.error(`[vip-room] register channel failed for ${user.email}:`, msg);
    return { ok: false, reason: msg };
  }
}

/**
 * 通知用戶 VIP 頻道已就緒(依 room.platform 走 Telegram 私訊 / Discord DM + Email)。
 * 個別失敗 graceful(記 error,不 throw)。
 */
export async function notifyVipRoomReady(userId: string): Promise<NotifyResult> {
  const room = await getVipRoomByUserId(userId);
  const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const user = userRows[0];
  if (!room || !room.inviteLink || !user) {
    return { ok: false, error: "room or user not found" };
  }

  const platform: VipPlatform = room.platform || "telegram";
  if (platform === "telegram" && !isVipTelegramBotConfigured()) {
    return { ok: false, error: "TELEGRAM_BOT_TOKEN not configured" };
  }
  if (platform === "discord" && !isDiscordBotConfigured()) {
    return { ok: false, error: "DISCORD_BOT_TOKEN not configured" };
  }

  const label = TIER_LABEL[room.tier] || room.tier;
  const platformLabel = platform === "telegram" ? "Telegram" : "Discord";
  const errors: string[] = [];
  let dmSent = false;
  let emailSent = false;

  // 平台私訊(Telegram 需 user 曾對 bot 按 /start;Discord 需與 bot 有共同 server)
  const platformUserId =
    platform === "telegram"
      ? await getTelegramPlatformUserId(userId)
      : await getDiscordPlatformUserId(userId);
  if (platformUserId) {
    try {
      const text = [
        `🎉 您的 VIP 私人頻道已開通！`,
        ``,
        `您的 ${label} 權益已啟用，我們已為您建立專屬 ${platformLabel} 私人頻道。`,
        ``,
        `點擊加入（邀請連結 30 天內有效，續費後自動延長）：`,
        room.inviteLink,
        ``,
        `加入後在頻道內 @atlas-bot 即可直接提問。`,
      ].join("\n");
      if (platform === "telegram") {
        await telegramSendMessage(platformUserId, text, {}, VT());
      } else {
        await discordSendDm(platformUserId, text);
      }
      dmSent = true;
      console.log(`[vip-room] ${platform} DM sent to ${platformUserId} (user ${user.email})`);
    } catch (e: any) {
      errors.push(`${platform} DM: ${e?.message || e}`);
      console.warn(`[vip-room] ${platform} DM failed for ${user.email}:`, e?.message);
    }
  }

  // Email
  try {
    await sendVipRoomReadyEmail(user.email, user.name, room.inviteLink, room.tier, platform);
    emailSent = true;
    console.log(`[vip-room] email sent to ${user.email}`);
  } catch (e: any) {
    errors.push(`email: ${e?.message || e}`);
    console.warn(`[vip-room] email failed for ${user.email}:`, e?.message);
  }

  const notifyOk = dmSent || emailSent;
  if (notifyOk) {
    await db
      .update(vipRooms)
      .set({ notifySentAt: new Date(), lastError: errors.length ? errors.join("; ") : null, updatedAt: new Date() })
      .where(eq(vipRooms.userId, userId));
  }

  return { ok: notifyOk, telegramSent: platform === "telegram" ? dmSent : false, discordSent: platform === "discord" ? dmSent : false, emailSent, error: errors.join("; ") || undefined };
}

/** 一站式: ensure + notify(給付款成功 / admin 改 tier 的觸發點用) */
export async function ensureVipRoomAndNotify(userId: string): Promise<EnsureVipRoomResult & { notify?: NotifyResult }> {
  const ensured = await ensureVipRoom(userId);
  if (!ensured.ok || !ensured.room || ensured.room.status !== "active") {
    return ensured;
  }
  const notify = await notifyVipRoomReady(userId);
  return { ...ensured, notify };
}

/**
 * tier 到期/降級 → 標記 room expired(保留 30 天)+ 通知。
 * 不即時刪除 Telegram 頻道(文件 §9.1:保留 30 天,真刪除由日後清理程序做)。
 */
export async function handleVipRoomTierExpired(userId: string): Promise<void> {
  const room = await getVipRoomByUserId(userId);
  if (!room) return; // 沒有 room 就不用處理
  // 2026-09-22：依政策分流（原本一律標 expired，池內群組永遠不回收）
  //   suspend（預設）= 暫停保留，續訂可原房恢復
  //   release       = 釋放回池，續訂重新分配
  const expiryPolicy = await getVipExpiryPolicy();
  if (room.status === "active" || room.status === "suspended") {
    if (expiryPolicy === "release") {
      await releaseVipRoomForUser(userId, "會籍到期：依政策釋放回池");
      console.log(`[vip-room] room ${room.channelId} released on expiry (policy=release, user ${userId})`);
    } else {
      await upsertRoom(userId, {
        status: "suspended",
        lastError: "會籍到期：暫停保留（續訂可原房恢復）",
      });
      console.log(`[vip-room] room ${room.channelId} suspended on expiry (policy=suspend, user ${userId})`);
    }
  }
  // 通知(graceful;依 room.platform 走對應平台 DM)
  const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const user = userRows[0];
  if (!user) return;
  try {
    const platform: VipPlatform = room.platform || "telegram";
    const platformUserId =
      platform === "telegram"
        ? await getTelegramPlatformUserId(userId)
        : await getDiscordPlatformUserId(userId);
    const botReady =
      platform === "telegram" ? isVipTelegramBotConfigured() : isDiscordBotConfigured();
    if (platformUserId && botReady) {
      const text = [
        `您的 VIP 私人頻道將於 30 天後關閉。`,
        ``,
        `您的 ${TIER_LABEL[room.tier] || room.tier} 會籍已到期/降級，頻道將保留 30 天（供您下載對話紀錄）。`,
        `若續費恢復會籍，頻道將立即恢復使用。`,
      ].join("\n");
      if (platform === "telegram") {
        await telegramSendMessage(platformUserId, text, {}, VT());
      } else {
        await discordSendDm(platformUserId, text);
      }
    }
    await sendVipRoomExpiredEmail(user.email, user.name, room.tier);
  } catch (e: any) {
    console.warn(`[vip-room] expiry notify failed for ${user.email}:`, e?.message);
  }
}

/** 觸發點共用入口(付款成功 / admin 改 tier)— fire-and-forget 由呼叫端決定 */
export async function triggerVipRoomProvisioning(userId: string): Promise<void> {
  try {
    await ensureVipRoomAndNotify(userId);
  } catch (e: any) {
    // 絕不讓 vip room 的失敗影響主流程(付款/管理操作)
    console.error(`[vip-room] triggerVipRoomProvisioning(${userId}) failed:`, e?.message || e);
  }
}

/** 觸發點共用入口(tier 降級)— fire-and-forget 由呼叫端決定 */
export async function triggerVipRoomTierExpired(userId: string): Promise<void> {
  try {
    await handleVipRoomTierExpired(userId);
  } catch (e: any) {
    console.error(`[vip-room] triggerVipRoomTierExpired(${userId}) failed:`, e?.message || e);
  }
}
