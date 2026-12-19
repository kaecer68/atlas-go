import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { eq, and, inArray } from "drizzle-orm";
import { db } from "../../src/db";
import { users, userPlatforms, vipRooms, vipRoomPool } from "../../src/db/schema";
import { buildApp } from "../../src/app";
import { settingsService } from "../../src/services/settings.service";
import type { FastifyInstance } from "fastify";
import {
  ensureVipRoom,
  ensureVipRoomAndNotify,
  getVipRoomByUserId,
  handleVipRoomTierExpired,
  registerVipRoomChannel,
  addPoolGroup,
  disablePoolGroup,
  getPoolStats,
  listPoolGroups,
  reEnablePoolGroup,
} from "../../src/services/vip-room.service";

// ─────────────────────────────────────────────────────────────
// VIP room 整合測試(DB 真實 + Telegram/Email mock)
//   - telegram-bot.service 整包 mock(避免打真實 Telegram)
//   - email.service 只 mock VIP 相關函式(其餘用原實作)
//
// 2026-08-20: 主流程改為「預建群組池」全自動分配(A2,業主拍板)。
//   ensureVipRoom 不再呼叫 createSupergroup(Bot API 10.x 已移除),
//   改為從 vip_room_pool 分配 available 群組 → createChatInviteLink → 通知。
//   測試因此改為:先 seed 池內群組,再驗證分配/邀請/通知。
// ─────────────────────────────────────────────────────────────

const {
  inviteLinkCalls,
  dmCalls,
  readyEmailCalls,
} = vi.hoisted(() => ({
  inviteLinkCalls: [] as { chatId: number; options: any }[],
  dmCalls: [] as { chatId: string; text: string }[],
  readyEmailCalls: [] as { to: string; name: string | null; inviteLink: string; tier: string }[],
}));

vi.mock("../../src/services/telegram-bot.service", () => ({
  isTelegramBotConfigured: vi.fn(() => true),
  isVipTelegramBotConfigured: vi.fn(() => true),
  vipTelegramToken: vi.fn(() => "test-vip-token"),
  telegramPromoteSelf: vi.fn(async () => undefined),
  telegramCreateInviteLink: vi.fn(async (chatId: number, options: any) => {
    inviteLinkCalls.push({ chatId, options });
    return { invite_link: "https://t.me/+MOCKVIPINVITE123456", creator: { id: 1, is_bot: true, first_name: "b" }, is_primary: false, is_revoked: false };
  }),
  telegramSendMessage: vi.fn(async (chatId: string, text: string) => {
    dmCalls.push({ chatId: String(chatId), text });
    return { message_id: 1, chat: { id: Number(chatId), type: "private" }, date: 1, text };
  }),
  telegramGetMe: vi.fn(async () => ({ id: 8978782168, is_bot: true, first_name: "Atlas-Go", username: "test_bot" })),
  telegramGetChat: vi.fn(async (chatId: number) => ({ id: chatId, type: "group", title: "Pool Group" })),
  telegramGetChatMember: vi.fn(async () => ({ status: "administrator" })),
}));

// A2 測試聚焦「預建群組池」行為 → 把 A1 MTProto 模擬為「不可用」,
// 確保池空時維持原 A2 pending 行為(不觸發真實 MTProto 建群)。
vi.mock("../../src/services/mtproto-bot.service", () => ({
  isMtprotoConfigured: vi.fn(() => false),
  hasMtprotoSession: vi.fn(() => false),
  mtprotoCreateGroup: vi.fn(async () => ({ ok: false, reason: "not configured (A2 test)" })),
  mtprotoLogin: vi.fn(async () => ({ ok: false, reason: "not configured (A2 test)" })),
  getMtprotoStatus: vi.fn(() => ({ configured: false, loggedIn: false, phone: "", botUsername: "", intervalMs: 10000 })),
  resolveBotUsername: vi.fn(() => "hermes_bot"),
}));

vi.mock("../../src/services/email.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/email.service")>();
  return {
    ...actual,
    sendVipRoomReadyEmail: vi.fn(async (to: string, name: string | null, inviteLink: string, tier: string) => {
      readyEmailCalls.push({ to, name, inviteLink, tier });
    }),
    sendVipRoomExpiredEmail: vi.fn(async () => undefined),
  };
});

let app: FastifyInstance;
const createdEmails: string[] = [];

/** seed 一個預建群組進池(全自動方案 A2 的前提) */
async function seedPool(channelId: string, title = "VIP Pool Group"): Promise<string> {
  const [row] = await db
    .insert(vipRoomPool)
    .values({ channelId, title, status: "available" })
    .returning();
  return row.id;
}

async function createUser(email: string, tier = "free", opts: { telegramUid?: string } = {}) {
  const [user] = await db.insert(users).values({
    email,
    passwordHash: "x",
    name: "VIP Room Test",
    status: "approved",
    emailVerified: true,
    membershipTier: tier as any,
    membershipExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    loginAttempts: 0,
  }).returning();
  createdEmails.push(email);
  if (opts.telegramUid) {
    await db.insert(userPlatforms).values({
      userId: user.id,
      platform: "telegram",
      platformUserId: opts.telegramUid,
      displayName: "TG VIP Test",
    });
  }
  return user;
}

describe("VIP Room 生命週期(全自動 A2 預建群組池)", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  beforeEach(async () => {
    inviteLinkCalls.length = 0;
    dmCalls.length = 0;
    readyEmailCalls.length = 0;
    // 清掉上一輪的池(本檔是唯一使用 vip_room_pool 的測試檔)
    await db.delete(vipRoomPool);
  });

  it("ensureVipRoom: 非 VIP tier → skipped(不分配群組)", async () => {
    const user = await createUser("vip-free@test.local", "free", { telegramUid: "tg_100" });
    const result = await ensureVipRoom(user.id);
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe(true);
    expect(inviteLinkCalls.length).toBe(0);
  });

  it("ensureVipRoom: pro + telegram 綁定 + 池有群組 → 分配 + invite link + DB active", async () => {
    await seedPool("-100999000111", "VIP Pool 01");
    const user = await createUser("vip-pro@test.local", "pro", { telegramUid: "tg_200" });
    const result = await ensureVipRoom(user.id);

    expect(result.ok).toBe(true);
    // 分配: 用池內群組建 invite link(不再呼叫已移除的 createSupergroup)
    expect(inviteLinkCalls.length).toBe(1);
    expect(String(inviteLinkCalls[0].chatId)).toBe("-100999000111");

    const room = await getVipRoomByUserId(user.id);
    expect(room).toBeDefined();
    expect(room!.status).toBe("active");
    expect(room!.channelId).toBe("-100999000111");
    expect(room!.inviteLink).toBe("https://t.me/+MOCKVIPINVITE123456");
    expect(room!.tier).toBe("pro");

    // 池群組 → assigned
    const poolRows = await db.select().from(vipRoomPool);
    expect(poolRows[0].status).toBe("assigned");
    expect(poolRows[0].assignedTo).toBe(user.id);
  });

  it("ensureVipRoom: pro 但無 telegram 綁定 → pending + lastError", async () => {
    const user = await createUser("vip-nobind@test.local", "pro");
    const result = await ensureVipRoom(user.id);

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("no telegram/discord binding");
    expect(inviteLinkCalls.length).toBe(0);

    const room = await getVipRoomByUserId(user.id);
    expect(room!.status).toBe("pending");
    expect(room!.lastError).toContain("telegram");
  });

  it("ensureVipRoom: pro + 綁定但池空 → pending + lastError(池耗盡)", async () => {
    const user = await createUser("vip-nopool@test.local", "pro", { telegramUid: "tg_250" });
    const result = await ensureVipRoom(user.id);

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("無可用群組");

    const room = await getVipRoomByUserId(user.id);
    expect(room!.status).toBe("pending");
    expect(room!.lastError).toContain("無可用群組");
    expect(inviteLinkCalls.length).toBe(0);
  });

  it("ensureVipRoom: idempotent(已 active 不重複分配)", async () => {
    await seedPool("-100999000222");
    const user = await createUser("vip-idem@test.local", "pro", { telegramUid: "tg_300" });
    await ensureVipRoom(user.id);
    await ensureVipRoom(user.id);

    expect(inviteLinkCalls.length).toBe(1);
  });

  it("ensureVipRoomAndNotify: 分配群組 + Telegram 私訊 + Email 通知 + notifySentAt", async () => {
    await seedPool("-100999000333");
    const user = await createUser("vip-notify@test.local", "pro", { telegramUid: "tg_400" });
    const result = await ensureVipRoomAndNotify(user.id);

    expect(result.ok).toBe(true);
    // DM 送到 telegram user
    expect(dmCalls.length).toBe(1);
    expect(dmCalls[0].chatId).toBe("tg_400");
    expect(dmCalls[0].text).toContain("https://t.me/+MOCKVIPINVITE123456");
    // Email
    expect(readyEmailCalls.length).toBe(1);
    expect(readyEmailCalls[0].to).toBe("vip-notify@test.local");
    expect(readyEmailCalls[0].inviteLink).toContain("MOCKVIPINVITE");

    const room = await getVipRoomByUserId(user.id);
    expect(room!.notifySentAt).toBeTruthy();
  });

  it("handleVipRoomTierExpired: active → suspended（預設政策=暫停保留）+ 通知", async () => {
    await seedPool("-100999000444");
    const user = await createUser("vip-expire@test.local", "pro", { telegramUid: "tg_500" });
    await ensureVipRoom(user.id);
    await handleVipRoomTierExpired(user.id);

    const room = await getVipRoomByUserId(user.id);
    // 2026-09-22：預設政策改為 suspend（暫停保留，續訂可原房恢復）；
    // 池內群組**仍保留指派**，不會被回收。
    expect(room!.status).toBe("suspended");
    const stillAssigned = await db
      .select()
      .from(vipRoomPool)
      .where(and(eq(vipRoomPool.channelId, "-100999000444"), eq(vipRoomPool.assignedTo, user.id)));
    expect(stillAssigned.length).toBe(1);
    // 到期通知(DM + email)
    const expireDm = dmCalls.find((c) => c.chatId === "tg_500" && c.text.includes("30 天後關閉"));
    expect(expireDm).toBeDefined();
  });

  it("handleVipRoomTierExpired: 政策=release → closed + 池內群組回 available", async () => {
    await settingsService.setAll({ vip_expiry_policy: "release" });
    const poolId = await seedPool("-100999000666");
    const user = await createUser("vip-expire-release@test.local", "pro", { telegramUid: "tg_4242" });
    await ensureVipRoom(user.id);
    await handleVipRoomTierExpired(user.id);

    const room = await getVipRoomByUserId(user.id);
    expect(room!.status).toBe("closed");
    const [poolRow] = await db.select().from(vipRoomPool).where(eq(vipRoomPool.id, poolId));
    expect(poolRow.status).toBe("available");
    expect(poolRow.assignedTo).toBeNull();
    // 還原預設政策，避免影響其他測試
    await settingsService.setAll({ vip_expiry_policy: "suspend" });
  });

  // ── 內部查詢 API ──
  it("GET /api/v1/internal/vip-room/:userId 回傳 channel info", async () => {
    await seedPool("-100999000555");
    const user = await createUser("vip-api@test.local", "pro", { telegramUid: "tg_600" });
    await ensureVipRoom(user.id);

    const res = await app.inject({ method: "GET", url: `/api/v1/internal/vip-room/${user.id}` });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.room.channelId).toBe("-100999000555");
    expect(body.room.inviteLink).toContain("t.me");
    expect(body.room.status).toBe("active");
    expect(body.room.tier).toBe("pro");
  });

  it("GET /api/v1/internal/vip-room/:userId 查無 → 404", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/internal/vip-room/00000000-0000-0000-0000-000000000000",
    });
    expect(res.statusCode).toBe(404);
  });

  it("GET /api/v1/internal/vip-room?userId=xxx(query 版) 也可用", async () => {
    await seedPool("-100999000666");
    const user = await createUser("vip-api2@test.local", "pro", { telegramUid: "tg_700" });
    await ensureVipRoom(user.id);

    const res = await app.inject({ method: "GET", url: `/api/v1/internal/vip-room?userId=${user.id}` });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).room.channelId).toBe("-100999000666");
  });

  // ── by-channel 反查(2026-08-24 H1 根治: hermes-authz fail-closed 用)──
  it("GET /api/v1/internal/vip-room/by-channel/:channelId 回傳 room", async () => {
    await seedPool("-100999002777");
    const user = await createUser("vip-byc@test.local", "pro", { telegramUid: "tg_2777" });
    await ensureVipRoom(user.id);

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/internal/vip-room/by-channel/-100999002777",
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.room.channelId).toBe("-100999002777");
    expect(body.room.userId).toBe(user.id);
    expect(body.room.status).toBe("active");
    expect(body.room.platform).toBe("telegram");
  });

  it("by-channel 帶 platform 過濾: 不屬該平台的 channel → 404", async () => {
    await seedPool("-100999002888");
    const user = await createUser("vip-byc2@test.local", "pro", { telegramUid: "tg_2888" });
    await ensureVipRoom(user.id);

    // room 是 telegram; 用 discord platform 過濾 → 查無
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/internal/vip-room/by-channel/-100999002888?platform=discord",
    });
    expect(res.statusCode).toBe(404);
    // 不帶 platform → 找得到
    const res2 = await app.inject({
      method: "GET",
      url: "/api/v1/internal/vip-room/by-channel/-100999002888",
    });
    expect(res2.statusCode).toBe(200);
  });

  it("by-channel 查無該 channel → 404 VIP_ROOM_NOT_FOUND", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/internal/vip-room/by-channel/-199999999999",
    });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe("VIP_ROOM_NOT_FOUND");
  });

  it("by-channel 缺 channelId → 400", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/internal/vip-room/by-channel/",
    });
    expect(res.statusCode).toBe(400);
  });

  it("GET /api/v1/internal/vip-room/:userId 缺參數 → 400", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/internal/vip-room/" });
    expect(res.statusCode).toBe(400);
  });

  // ── admin PATCH hook(任務書: admin 改 tier 的 route 必須 hook) ──
  it("admin PATCH 升 pro → 觸發分配群組 + 通知", async () => {
    await seedPool("-100999000777");
    // 建 admin + 目標 user(pro 前先 free + telegram 綁定)
    const adminEmail = "vip-admin@test.local";
    await app.inject({
      method: "POST", url: "/api/v1/applications",
      payload: { email: adminEmail, password: "TestPass!2026", name: "VIP Admin" },
    });
    createdEmails.push(adminEmail);
    await db.update(users).set({ status: "approved", emailVerified: true, role: "admin" }).where(eq(users.email, adminEmail));
    const adminLogin = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { email: adminEmail, password: "TestPass!2026" },
    });
    const adminTok = JSON.parse(adminLogin.body).accessToken;

    const user = await createUser("vip-hook@test.local", "free", { telegramUid: "tg_800" });

    // admin PATCH: tier free → pro
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/users/${user.id}`,
      headers: { Authorization: `Bearer ${adminTok}` },
      payload: { membershipTier: "pro", membershipExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() },
    });
    expect(res.statusCode).toBe(200);

    // 觸發是 fire-and-forget → 給 async 時間完成
    await new Promise((r) => setTimeout(r, 300));
    const room = await getVipRoomByUserId(user.id);
    expect(room).toBeDefined();
    expect(room!.status).toBe("active");
    expect(room!.channelId).toBe("-100999000777");
    expect(inviteLinkCalls.length).toBe(1);
    expect(dmCalls.some((c) => c.chatId === "tg_800")).toBe(true);
  });

  it("admin PATCH 降級 pro→free → room 標記 expired", async () => {
    await seedPool("-100999000888");
    const adminEmail2 = "vip-admin2@test.local";
    await app.inject({
      method: "POST", url: "/api/v1/applications",
      payload: { email: adminEmail2, password: "TestPass!2026", name: "VIP Admin2" },
    });
    createdEmails.push(adminEmail2);
    await db.update(users).set({ status: "approved", emailVerified: true, role: "admin" }).where(eq(users.email, adminEmail2));
    const adminLogin2 = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { email: adminEmail2, password: "TestPass!2026" },
    });
    const adminTok2 = JSON.parse(adminLogin2.body).accessToken;

    const user = await createUser("vip-down@test.local", "pro", { telegramUid: "tg_900" });
    await ensureVipRoom(user.id);
    expect((await getVipRoomByUserId(user.id))!.status).toBe("active");

    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/admin/users/${user.id}`,
      headers: { Authorization: `Bearer ${adminTok2}` },
      payload: { membershipTier: "free" },
    });
    expect(res.statusCode).toBe(200);

    await new Promise((r) => setTimeout(r, 300));
    const room = await getVipRoomByUserId(user.id);
    // 2026-09-22：預設政策 suspend（暫停保留）；release 政策下才會變 closed
    expect(room!.status).toBe("suspended");
  });

  // ── admin VIP room 管理端點 ──
  it("registerVipRoomChannel: 註冊手動頻道 → active + invite link + 通知", async () => {
    const user = await createUser("vip-reg@test.local", "pro", { telegramUid: "tg_1100" });
    const result = await registerVipRoomChannel(user.id, "-100999000222");

    expect(result.ok).toBe(true);
    expect(result.room!.status).toBe("active");
    expect(result.room!.channelId).toBe("-100999000222");
    expect(result.room!.inviteLink).toContain("MOCKVIPINVITE");
    // 通知由 route 層呼叫(下一個 test 驗證);此處只驗證註冊 + invite link
    expect(inviteLinkCalls.some((i) => String(i.chatId) === "-100999000222")).toBe(true);
    expect(dmCalls.some((c) => c.chatId === "tg_1100")).toBe(false);
  });

  it("admin POST /users/:id/vip-room/channel 註冊 → ok + notify", async () => {
    const adminEmail = "vip-regadmin@test.local";
    await app.inject({
      method: "POST", url: "/api/v1/applications",
      payload: { email: adminEmail, password: "TestPass!2026", name: "VIP RegAdmin" },
    });
    createdEmails.push(adminEmail);
    await db.update(users).set({ status: "approved", emailVerified: true, role: "admin" }).where(eq(users.email, adminEmail));
    const login = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { email: adminEmail, password: "TestPass!2026" },
    });
    const tok = JSON.parse(login.body).accessToken;

    const user = await createUser("vip-regapi@test.local", "pro", { telegramUid: "tg_1200" });

    const res = await app.inject({
      method: "POST",
      url: `/api/v1/admin/users/${user.id}/vip-room/channel`,
      headers: { Authorization: `Bearer ${tok}` },
      payload: { channelId: "-100999000333" },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.room.channelId).toBe("-100999000333");
    expect(body.room.status).toBe("active");
    expect(body.notify.telegramSent).toBe(true);
    expect(dmCalls.some((c) => c.chatId === "tg_1200" && c.text.includes("https://t.me/+MOCKVIPINVITE123456"))).toBe(true);
  });

  it("GET /api/v1/admin/vip-rooms 列出 + POST retry", async () => {
    await seedPool("-100999000999");
    const adminEmail3 = "vip-admin3@test.local";
    await app.inject({
      method: "POST", url: "/api/v1/applications",
      payload: { email: adminEmail3, password: "TestPass!2026", name: "VIP Admin3" },
    });
    createdEmails.push(adminEmail3);
    await db.update(users).set({ status: "approved", emailVerified: true, role: "admin" }).where(eq(users.email, adminEmail3));
    const adminLogin3 = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { email: adminEmail3, password: "TestPass!2026" },
    });
    const adminTok3 = JSON.parse(adminLogin3.body).accessToken;

    const user = await createUser("vip-adminlist@test.local", "pro", { telegramUid: "tg_1000" });
    await ensureVipRoom(user.id);

    const list = await app.inject({
      method: "GET", url: "/api/v1/admin/vip-rooms",
      headers: { Authorization: `Bearer ${adminTok3}` },
    });
    expect(list.statusCode).toBe(200);
    const rooms = JSON.parse(list.body).rooms;
    expect(rooms.some((r: any) => r.userId === user.id && r.channelId === "-100999000999")).toBe(true);

    const retry = await app.inject({
      method: "POST", url: `/api/v1/admin/users/${user.id}/vip-room/retry`,
      headers: { Authorization: `Bearer ${adminTok3}` },
    });
    expect(retry.statusCode).toBe(200);
    const retryBody = JSON.parse(retry.body);
    expect(retryBody.ok).toBe(true);
    expect(retryBody.room.channelId).toBe("-100999000999");
  });
})

describe("VIP 預建群組池(全自動 A2)", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
    await db.delete(vipRoomPool);
  });

  beforeEach(async () => {
    inviteLinkCalls.length = 0;
    // 清掉上一輪的池(本檔是唯一使用 vip_room_pool 的測試檔)
    await db.delete(vipRoomPool);
  });

  // ── 池管理 service ──
  it("addPoolGroup: 註冊群組進池 → available + title 自動抓取", async () => {
    const result = await addPoolGroup("-100777000001");
    expect(result.ok).toBe(true);
    expect(result.group!.status).toBe("available");
    expect(result.group!.channelId).toBe("-100777000001");
    expect(result.group!.title).toBe("Pool Group"); // 從 mock getChat 抓

    const stats = await getPoolStats();
    expect(stats.total).toBe(1);
    expect(stats.available).toBe(1);
  });

  it("addPoolGroup: 重複註冊同一群組 → 拒絕", async () => {
    await addPoolGroup("-100777000002");
    const again = await addPoolGroup("-100777000002");
    expect(again.ok).toBe(false);
    expect(again.reason).toContain("已在池中");
  });

  it("disablePoolGroup: 停用 available 群組 → disabled;再 re-enable → available", async () => {
    const r = await addPoolGroup("-100777000003");
    const id = r.group!.id;

    const dis = await disablePoolGroup(id);
    expect(dis.ok).toBe(true);
    expect((await getPoolStats()).available).toBe(0);
    expect((await getPoolStats()).disabled).toBe(1);

    const re = await reEnablePoolGroup(id);
    expect(re.ok).toBe(true);
    expect((await getPoolStats()).available).toBe(1);
    expect((await getPoolStats()).disabled).toBe(0);
  });

  it("disablePoolGroup: assigned 群組不可停用", async () => {
    const r = await addPoolGroup("-100777000004");
    const user = await createUser("pool-assign@test.local", "pro", { telegramUid: "tg_p1" });
    await ensureVipRoom(user.id);
    expect((await getPoolStats()).assigned).toBe(1);

    const dis = await disablePoolGroup(r.group!.id);
    expect(dis.ok).toBe(false);
    expect(dis.reason).toContain("已分配");
  });

  // ── 分配邏輯 ──
  it("ensureVipRoom: 依序消耗池內群組(FIFO)", async () => {
    await addPoolGroup("-100777000010");
    await addPoolGroup("-100777000011");
    const u1 = await createUser("pool-fifo1@test.local", "pro", { telegramUid: "tg_f1" });
    const u2 = await createUser("pool-fifo2@test.local", "pro", { telegramUid: "tg_f2" });

    const r1 = await ensureVipRoom(u1.id);
    expect(r1.ok).toBe(true);
    expect(r1.room!.channelId).toBe("-100777000010");

    const r2 = await ensureVipRoom(u2.id);
    expect(r2.ok).toBe(true);
    expect(r2.room!.channelId).toBe("-100777000011");

    const stats = await getPoolStats();
    expect(stats.available).toBe(0);
    expect(stats.assigned).toBe(2);
  });

  it("ensureVipRoom: 池空 → pending + lastError 提示補池", async () => {
    const user = await createUser("pool-empty@test.local", "pro", { telegramUid: "tg_e1" });
    const result = await ensureVipRoom(user.id);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("無可用群組");
    expect((await getPoolStats()).available).toBe(0);
  });

  it("ensureVipRoom: disabled 群組不被分配", async () => {
    const r = await addPoolGroup("-100777000020");
    await disablePoolGroup(r.group!.id);
    const user = await createUser("pool-disabled@test.local", "pro", { telegramUid: "tg_d1" });
    const result = await ensureVipRoom(user.id);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("無可用群組");
  });

  // ── admin API ──
  it("admin API: GET pool + POST pool + DELETE pool 完整流程", async () => {
    const adminEmail = "pool-admin@test.local";
    await app.inject({
      method: "POST", url: "/api/v1/applications",
      payload: { email: adminEmail, password: "TestPass!2026", name: "Pool Admin" },
    });
    createdEmails.push(adminEmail);
    await db.update(users).set({ status: "approved", emailVerified: true, role: "admin" }).where(eq(users.email, adminEmail));
    const login = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { email: adminEmail, password: "TestPass!2026" },
    });
    const tok = JSON.parse(login.body).accessToken;
    const auth = { Authorization: `Bearer ${tok}` };

    // 初始空池
    const empty = await app.inject({ method: "GET", url: "/api/v1/admin/vip-rooms/pool", headers: auth });
    expect(empty.statusCode).toBe(200);
    expect(JSON.parse(empty.body).stats.available).toBe(0);

    // 註冊
    const add = await app.inject({
      method: "POST", url: "/api/v1/admin/vip-rooms/pool",
      headers: auth,
      payload: { channelId: "-100777000030", title: "VIP-30" },
    });
    expect(add.statusCode).toBe(200);
    const addBody = JSON.parse(add.body);
    expect(addBody.ok).toBe(true);
    expect(addBody.group.title).toBe("VIP-30");
    expect(addBody.stats.available).toBe(1);

    // 重複註冊 → 502
    const dup = await app.inject({
      method: "POST", url: "/api/v1/admin/vip-rooms/pool",
      headers: auth,
      payload: { channelId: "-100777000030" },
    });
    expect(dup.statusCode).toBe(502);

    // 停用
    const del = await app.inject({
      method: "DELETE", url: `/api/v1/admin/vip-rooms/pool/${addBody.group.id}`,
      headers: auth,
    });
    expect(del.statusCode).toBe(200);
    expect(JSON.parse(del.body).stats.available).toBe(0);
    expect(JSON.parse(del.body).stats.disabled).toBe(1);

    // re-enable
    const re = await app.inject({
      method: "POST", url: `/api/v1/admin/vip-rooms/pool/${addBody.group.id}/re-enable`,
      headers: auth,
    });
    expect(re.statusCode).toBe(200);
    expect(JSON.parse(re.body).stats.available).toBe(1);

    // 列出
    const list = await app.inject({ method: "GET", url: "/api/v1/admin/vip-rooms/pool", headers: auth });
    expect(list.statusCode).toBe(200);
    const groups = JSON.parse(list.body).groups;
    expect(groups.some((g: any) => g.channelId === "-100777000030" && g.status === "available")).toBe(true);
  });

  it("admin API: POST pool 需要 admin 權限(未登入 → 401)", async () => {
    const res = await app.inject({
      method: "POST", url: "/api/v1/admin/vip-rooms/pool",
      payload: { channelId: "-100777000040" },
    });
    expect(res.statusCode).toBe(401);
  });
})
