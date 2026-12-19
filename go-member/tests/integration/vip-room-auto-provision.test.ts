import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { eq, and, inArray } from "drizzle-orm";
import { db } from "../../src/db";
import { users, userPlatforms, vipRooms, vipRoomPool } from "../../src/db/schema";
import { buildApp } from "../../src/app";
import { redis } from "../../src/db/redis";
import type { FastifyInstance } from "fastify";
import {
  ensureVipRoom,
  ensureVipRoomAndNotify,
  getVipRoomByUserId,
  autoProvisionPool,
  getPoolStats,
} from "../../src/services/vip-room.service";

// ─────────────────────────────────────────────────────────────
// A1 MTProto 全自動建群整合測試(DB 真實 + mtproto/telegram/email mock)
//
// 驗證:
//   - autoProvisionPool: MTProto 建群 → 入池 available → stats
//   - autoProvisionPool: 未登入/未設定 → graceful failed
//   - ensureVipRoom: 池空 + MTProto 可用 → 自動補建 1 群 → 分配成功
//   - ensureVipRoom: MTProto 不可用 + 池空 → pending(維持 A2 行為)
//   - admin API POST /api/v1/admin/vip-rooms/pool/auto-provision
// ─────────────────────────────────────────────────────────────

const {
  mtprotoGroups,
  loginCalls,
} = vi.hoisted(() => ({
  mtprotoGroups: [] as { chatId: string; title: string; inviteLink: string; channelId: string; accessHash: string }[],
  loginCalls: [] as any[],
}));

vi.mock("../../src/services/mtproto-bot.service", () => ({
  isMtprotoConfigured: vi.fn(() => true),
  hasMtprotoSession: vi.fn(() => true),
  mtprotoCreateGroup: vi.fn(async (title: string) => {
    if (process.env.MTPROTO_FAIL === "1") {
      return { ok: false, reason: "模擬建群失敗(風控)" };
    }
    const idx = mtprotoGroups.length + 1;
    const chatId = `-1009000000${String(idx).padStart(3, "0")}`;
    const group = { chatId, channelId: chatId.slice(4), accessHash: "999", title, inviteLink: "https://t.me/+MTPROTOINVITE" + idx };
    mtprotoGroups.push(group);
    return { ok: true, group };
  }),
  mtprotoLogin: vi.fn(async () => {
    loginCalls.push({});
    return { ok: true, sessionString: "FAKE", userId: "1" };
  }),
  getMtprotoStatus: vi.fn(() => ({ configured: true, loggedIn: true, phone: "+886", botUsername: "hermes_bot", intervalMs: 0 })),
  resolveBotUsername: vi.fn(() => "hermes_bot"),
}));

// telegram bot service mock(addPoolGroup 驗證用)
vi.mock("../../src/services/telegram-bot.service", () => ({
  isTelegramBotConfigured: vi.fn(() => true),

  isVipTelegramBotConfigured: vi.fn(() => true),

  vipTelegramToken: vi.fn(() => "test-vip-token"),
  telegramPromoteSelf: vi.fn(async () => undefined),
  telegramCreateInviteLink: vi.fn(async (chatId: number) => ({
    invite_link: "https://t.me/+MOCKPOOLINVITE",
    creator: { id: 1, is_bot: true, first_name: "b" },
    is_primary: false,
    is_revoked: false,
  })),
  telegramSendMessage: vi.fn(async () => ({ message_id: 1, chat: { id: 1, type: "private" }, date: 1 })),
  telegramGetMe: vi.fn(async () => ({ id: 8978782168, is_bot: true, first_name: "Atlas-Go", username: "test_bot" })),
  telegramGetChat: vi.fn(async (chatId: number) => ({ id: chatId, type: "supergroup", title: "Auto Provision" })),
  telegramGetChatMember: vi.fn(async () => ({ status: "administrator" })),
}));

vi.mock("../../src/services/email.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/email.service")>();
  return {
    ...actual,
    sendVipRoomReadyEmail: vi.fn(async () => undefined),
    sendVipRoomExpiredEmail: vi.fn(async () => undefined),
  };
});

let app: FastifyInstance;
const createdEmails: string[] = [];

async function loginAdmin(email: string, password: string): Promise<string> {
  // 清掉該 email 的 login rate-limit (60s/5次; 避免跨 run 累積 429)
  // (其他測試如 admin-logos / banned 也有相同處理)
  await redis.del(`login:${email}`);
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { email, password },
  });
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body).accessToken;
}

async function createUser(email: string, tier = "free", opts: { telegramUid?: string } = {}) {
  const [user] = await db.insert(users).values({
    email,
    passwordHash: "x",
    name: "A1 Test",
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
      displayName: "A1 TG",
    });
  }
  return user;
}

describe("VIP Room A1 MTProto 全自動建群", () => {
  beforeAll(async () => {
    process.env.VIP_ROOM_AUTO_PROVISION_ENABLED = "true";
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  beforeEach(async () => {
    mtprotoGroups.length = 0;
    loginCalls.length = 0;
    delete process.env.MTPROTO_FAIL;
    await db.delete(vipRoomPool);
  });

  it("autoProvisionPool: 建 2 群 → 入池 available → stats 正確", async () => {
    const result = await autoProvisionPool("telegram", 2);
    expect(result.ok).toBe(true);
    expect(result.created.length).toBe(2);
    expect(mtprotoGroups.length).toBe(2);
    // 池內 2 個 available
    const rows = await db.select().from(vipRoomPool);
    expect(rows.length).toBe(2);
    expect(rows.every((r) => r.status === "available")).toBe(true);
    expect(rows.every((r) => r.platform === "telegram")).toBe(true);
    const stats = await getPoolStats();
    expect(stats.available).toBe(2);
  });

  it("autoProvisionPool: 建群失敗 → graceful failed + 不入池", async () => {
    process.env.MTPROTO_FAIL = "1";
    const result = await autoProvisionPool("telegram", 2);
    expect(result.ok).toBe(false);
    expect(result.created.length).toBe(0);
    expect(result.failed.length).toBe(2);
    const rows = await db.select().from(vipRoomPool);
    expect(rows.length).toBe(0);
  });

  it("autoProvisionPool: discord → 不支援 graceful", async () => {
    const result = await autoProvisionPool("discord", 1);
    expect(result.ok).toBe(false);
    expect(result.failed[0].reason).toContain("不支援 MTProto");
  });

  it("ensureVipRoom: 池空 + MTProto 可用 → 自動補建 1 群 → 分配成功(active)", async () => {
    const user = await createUser("a1-autoprov@test.local", "pro", { telegramUid: "tg_a1_1" });
    const result = await ensureVipRoom(user.id);

    expect(result.ok).toBe(true);
    // 自動補建了一群並分配給 user
    expect(mtprotoGroups.length).toBe(1);
    const room = await getVipRoomByUserId(user.id);
    expect(room!.status).toBe("active");
    expect(room!.channelId).toBe(mtprotoGroups[0].chatId);
    expect(room!.inviteLink).toContain("t.me");

    const poolRows = await db.select().from(vipRoomPool);
    expect(poolRows[0].status).toBe("assigned");
    expect(poolRows[0].assignedTo).toBe(user.id);
  });

  it("ensureVipRoom: MTProto 建群失敗 + 池空 → pending(維持 A2 行為)", async () => {
    process.env.MTPROTO_FAIL = "1";
    const user = await createUser("a1-fail@test.local", "pro", { telegramUid: "tg_a1_2" });
    const result = await ensureVipRoom(user.id);

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("無可用群組");
    const room = await getVipRoomByUserId(user.id);
    expect(room!.status).toBe("pending");
  });

  it("ensureVipRoomAndNotify: 自動補建 + 通知(DM + email)", async () => {
    const user = await createUser("a1-notify@test.local", "pro", { telegramUid: "tg_a1_3" });
    const result = await ensureVipRoomAndNotify(user.id);

    expect(result.ok).toBe(true);
    expect(mtprotoGroups.length).toBe(1);
    const room = await getVipRoomByUserId(user.id);
    expect(room!.status).toBe("active");
    expect(room!.notifySentAt).toBeTruthy();
  });

  it("admin API: POST /api/v1/admin/vip-rooms/pool/auto-provision {count:2}", async () => {
    const adminEmail = "a1-admin@test.local";
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: { email: adminEmail, password: "TestPass!2026", name: "A1 Admin" },
    });
    createdEmails.push(adminEmail);
    await db.update(users).set({ status: "approved", emailVerified: true, role: "admin" }).where(eq(users.email, adminEmail));
    const tok = await loginAdmin(adminEmail, "TestPass!2026");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/vip-rooms/pool/auto-provision",
      payload: { count: 2 },
      headers: { Authorization: `Bearer ${tok}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.ok).toBe(true);
    expect(body.created.length).toBe(2);
    expect(body.stats.available).toBe(2);
  });

  it("admin API: count 超出範圍 → 400 validation", async () => {
    const adminEmail = "a1-admin2@test.local";
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: { email: adminEmail, password: "TestPass!2026", name: "A1 Admin2" },
    });
    createdEmails.push(adminEmail);
    await db.update(users).set({ status: "approved", emailVerified: true, role: "admin" }).where(eq(users.email, adminEmail));
    const tok = await loginAdmin(adminEmail, "TestPass!2026");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/admin/vip-rooms/pool/auto-provision",
      payload: { count: 99 },
      headers: { Authorization: `Bearer ${tok}` },
    });
    expect(res.statusCode).toBe(400);
  });
});
