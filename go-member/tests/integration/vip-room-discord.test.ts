import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { eq, and, inArray } from "drizzle-orm";
import { db } from "../../src/db";
import { users, userPlatforms, vipRooms, vipRoomPool } from "../../src/db/schema";
import { buildApp } from "../../src/app";
import type { FastifyInstance } from "fastify";
import {
  ensureVipRoom,
  ensureVipRoomAndNotify,
  getVipRoomByUserId,
  addPoolGroup,
  getPoolStats,
  listPoolGroups,
} from "../../src/services/vip-room.service";

// ─────────────────────────────────────────────────────────────
// VIP room 多平台化整合測試(Discord 池;DB 真實 + Discord/Telegram/Email mock)
//   - discord-bot.service 整包 mock(避免打真實 Discord API)
//   - telegram-bot.service 整包 mock(供 telegram 路徑回歸)
//   - email.service 只 mock VIP 相關函式
//
// 2026-08-20: 業主指示 telegram/discord 各預建 3 個私人群組做 VIP 私人頻道。
//   驗證: pool 帶 platform、discord 驗證(頻道存在 + invite 權限)、
//   依綁定挑平台(先 telegram 後 discord)、platform 過濾內部 API、Discord DM 通知。
// ─────────────────────────────────────────────────────────────

const {
  discordChannelCalls,
  discordInviteCalls,
  discordDmCalls,
  telegramInviteCalls,
  readyEmailCalls,
} = vi.hoisted(() => ({
  discordChannelCalls: [] as { channelId: string }[],
  discordInviteCalls: [] as { channelId: string; options: any }[],
  discordDmCalls: [] as { userId: string; text: string }[],
  telegramInviteCalls: [] as { chatId: string; options: any }[],
  readyEmailCalls: [] as { to: string; name: string | null; inviteLink: string; tier: string; platform?: string }[],
}));

vi.mock("../../src/services/discord-bot.service", () => ({
  isDiscordBotConfigured: vi.fn(() => true),
  discordGetMe: vi.fn(async () => ({ id: "111111111111111111", username: "Atlas-Go", bot: true })),
  discordGetChannelInfo: vi.fn(async (channelId: string) => {
    discordChannelCalls.push({ channelId });
    return { id: channelId, type: 0, guild_id: "777777777777777777", name: "vip-pool-channel" };
  }),
  discordCreateChannelInvite: vi.fn(async (channelId: string, options: any) => {
    discordInviteCalls.push({ channelId, options });
    return "https://discord.gg/MOCKDISCORDINVITE";
  }),
  discordSendDm: vi.fn(async (userId: string, text: string) => {
    discordDmCalls.push({ userId, text });
    return { id: "1", channel_id: "222222222222222222", content: text };
  }),
}));

vi.mock("../../src/services/telegram-bot.service", () => ({
  isTelegramBotConfigured: vi.fn(() => true),

  isVipTelegramBotConfigured: vi.fn(() => true),

  vipTelegramToken: vi.fn(() => "test-vip-token"),
  telegramPromoteSelf: vi.fn(async () => undefined),
  telegramCreateInviteLink: vi.fn(async (chatId: number, options: any) => {
    telegramInviteCalls.push({ chatId: String(chatId), options });
    return { invite_link: "https://t.me/+MOCKTGINVITE", creator: { id: 1, is_bot: true, first_name: "b" }, is_primary: false, is_revoked: false };
  }),
  telegramSendMessage: vi.fn(async () => ({ message_id: 1, chat: { id: 1, type: "private" }, date: 1, text: "" })),
  telegramGetMe: vi.fn(async () => ({ id: 8978782168, is_bot: true, first_name: "Atlas-Go", username: "test_bot" })),
  telegramGetChat: vi.fn(async (chatId: number) => ({ id: chatId, type: "group", title: "TG Pool Group" })),
  telegramGetChatMember: vi.fn(async () => ({ status: "administrator" })),
}));

vi.mock("../../src/services/email.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/email.service")>();
  return {
    ...actual,
    sendVipRoomReadyEmail: vi.fn(async (to: string, name: string | null, inviteLink: string, tier: string, platform?: string) => {
      readyEmailCalls.push({ to, name, inviteLink, tier, platform });
    }),
    sendVipRoomExpiredEmail: vi.fn(async () => undefined),
  };
});

let app: FastifyInstance;
const createdEmails: string[] = [];

/** seed 一個預建群組進池(可指定 platform) */
async function seedPool(channelId: string, platform: "telegram" | "discord" = "telegram", title?: string): Promise<string> {
  const [row] = await db
    .insert(vipRoomPool)
    .values({ channelId, title: title || `Pool ${channelId}`, status: "available", platform })
    .returning();
  return row.id;
}

async function createUser(email: string, tier = "free", opts: { telegramUid?: string; discordUid?: string } = {}) {
  const [user] = await db.insert(users).values({
    email,
    passwordHash: "x",
    name: "VIP Discord Test",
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
  if (opts.discordUid) {
    await db.insert(userPlatforms).values({
      userId: user.id,
      platform: "discord",
      platformUserId: opts.discordUid,
      displayName: "DC VIP Test",
    });
  }
  return user;
}

describe("VIP Room 多平台化(Discord 池)", () => {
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
    discordChannelCalls.length = 0;
    discordInviteCalls.length = 0;
    discordDmCalls.length = 0;
    telegramInviteCalls.length = 0;
    readyEmailCalls.length = 0;
    await db.delete(vipRoomPool);
  });

  // ── 池管理:discord 註冊 ──
  it("addPoolGroup: platform=discord → 驗證頻道 + invite 權限 → 寫入池(platform=discord)", async () => {
    const result = await addPoolGroup("998877665544332211", { platform: "discord" });

    expect(result.ok).toBe(true);
    expect(result.group!.status).toBe("available");
    expect(result.group!.platform).toBe("discord");
    expect(result.group!.channelId).toBe("998877665544332211");
    expect(result.group!.title).toBe("vip-pool-channel"); // 從 mock getChannelInfo 抓 name

    // 驗證呼叫了 discord API(channel 存在 + invite 權限)
    expect(discordChannelCalls.some((c) => c.channelId === "998877665544332211")).toBe(true);
    expect(discordInviteCalls.some((c) => c.channelId === "998877665544332211")).toBe(true);
  });

  it("addPoolGroup: discord 與 telegram 同 channelId 可共存(不同平台不衝突)", async () => {
    await addPoolGroup("-1001234567890", { platform: "telegram" });
    const dc = await addPoolGroup("-1001234567890", { platform: "discord" });
    expect(dc.ok).toBe(true);
    expect(dc.group!.platform).toBe("discord");

    const groups = await listPoolGroups();
    expect(groups.filter((g) => g.channelId === "-1001234567890").length).toBe(2);
    expect(groups.filter((g) => g.channelId === "-1001234567890" && g.platform === "telegram").length).toBe(1);
    expect(groups.filter((g) => g.channelId === "-1001234567890" && g.platform === "discord").length).toBe(1);
  });

  it("addPoolGroup: 同平台重複註冊 → 拒絕", async () => {
    await addPoolGroup("998877665544332222", { platform: "discord" });
    const again = await addPoolGroup("998877665544332222", { platform: "discord" });
    expect(again.ok).toBe(false);
    expect(again.reason).toContain("已在池中");
  });

  it("addPoolGroup: 缺 DISCORD_BOT_TOKEN → graceful reason", async () => {
    // 直接以未 mock 的方式驗證:isDiscordBotConfigured=false 時 addPoolGroup 回 reason
    const { isDiscordBotConfigured } = await import("../../src/services/discord-bot.service");
    (isDiscordBotConfigured as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(false);
    const result = await addPoolGroup("998877665544332233", { platform: "discord" });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("DISCORD_BOT_TOKEN not configured");
    expect(discordChannelCalls.length).toBe(0);
  });

  // ── 分配:依綁定挑平台 ──
  it("ensureVipRoom: 僅 discord 綁定 → 從 discord 池分配(room.platform=discord)", async () => {
    await seedPool("998877665544332244", "discord", "DC VIP Pool 01");
    const user = await createUser("vip-dc@test.local", "pro", { discordUid: "dc_100" });

    const result = await ensureVipRoom(user.id);
    expect(result.ok).toBe(true);

    // 用 discord bot 建 invite
    expect(discordInviteCalls.length).toBe(1);
    expect(discordInviteCalls[0].channelId).toBe("998877665544332244");
    expect(telegramInviteCalls.length).toBe(0);

    const room = await getVipRoomByUserId(user.id);
    expect(room).toBeDefined();
    expect(room!.status).toBe("active");
    expect(room!.platform).toBe("discord");
    expect(room!.channelId).toBe("998877665544332244");
    expect(room!.inviteLink).toBe("https://discord.gg/MOCKDISCORDINVITE");

    // 池群組 → assigned
    const poolRows = await db.select().from(vipRoomPool);
    expect(poolRows[0].status).toBe("assigned");
    expect(poolRows[0].platform).toBe("discord");
    expect(poolRows[0].assignedTo).toBe(user.id);
  });

  it("ensureVipRoom: telegram + discord 都綁定 → 優先 telegram(先 telegram 後 discord)", async () => {
    await seedPool("998877665544332255", "discord", "DC Pool");
    await seedPool("-1009988776655", "telegram", "TG Pool");
    const user = await createUser("vip-both@test.local", "pro", { telegramUid: "tg_both", discordUid: "dc_both" });

    const result = await ensureVipRoom(user.id);
    expect(result.ok).toBe(true);
    expect(result.room!.platform).toBe("telegram");
    expect(result.room!.channelId).toBe("-1009988776655");
    expect(discordInviteCalls.length).toBe(0);
    expect(telegramInviteCalls.length).toBe(1);
  });

  it("ensureVipRoom: 僅 telegram 綁定 → 走 telegram 池(回歸;不動既有流程)", async () => {
    await seedPool("-100777000001", "telegram", "TG Pool");
    const user = await createUser("vip-tg-only@test.local", "pro", { telegramUid: "tg_only" });

    const result = await ensureVipRoom(user.id);
    expect(result.ok).toBe(true);
    expect(result.room!.platform).toBe("telegram");
    expect(result.room!.channelId).toBe("-100777000001");
    expect(discordInviteCalls.length).toBe(0);
  });

  it("ensureVipRoom: discord 綁定但 discord 池空 → pending(不誤用 telegram 池)", async () => {
    await seedPool("-100777000002", "telegram", "TG Pool");
    const user = await createUser("vip-dc-empty@test.local", "pro", { discordUid: "dc_empty" });

    const result = await ensureVipRoom(user.id);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("無可用群組");
    expect(result.reason).toContain("discord");

    const room = await getVipRoomByUserId(user.id);
    expect(room!.status).toBe("pending");
    expect(room!.platform).toBe("discord");
    expect(discordInviteCalls.length).toBe(0);
  });

  it("ensureVipRoom: 池各平台獨立(FIFO 不跨平台)", async () => {
    await seedPool("998877665544332266", "discord", "DC-1");
    await seedPool("998877665544332277", "discord", "DC-2");
    await seedPool("-100777000003", "telegram", "TG-1");
    const u1 = await createUser("vip-fifo1@test.local", "pro", { discordUid: "dc_f1" });
    const u2 = await createUser("vip-fifo2@test.local", "pro", { discordUid: "dc_f2" });

    const r1 = await ensureVipRoom(u1.id);
    const r2 = await ensureVipRoom(u2.id);
    expect(r1.room!.channelId).toBe("998877665544332266");
    expect(r2.room!.channelId).toBe("998877665544332277");

    const stats = await getPoolStats();
    expect(stats.assigned).toBe(2);
    // telegram 池未動
    const tg = await db.select().from(vipRoomPool).where(and(eq(vipRoomPool.platform, "telegram"), eq(vipRoomPool.channelId, "-100777000003")));
    expect(tg[0].status).toBe("available");
  });

  // ── 通知:discord DM + Email ──
  it("ensureVipRoomAndNotify: discord room → Discord DM + Email(含 platform)", async () => {
    await seedPool("998877665544332288", "discord", "DC Notify");
    const user = await createUser("vip-dc-notify@test.local", "pro", { discordUid: "dc_200" });

    const result = await ensureVipRoomAndNotify(user.id);
    expect(result.ok).toBe(true);

    // Discord DM 送到 discord user
    expect(discordDmCalls.length).toBe(1);
    expect(discordDmCalls[0].userId).toBe("dc_200");
    expect(discordDmCalls[0].text).toContain("https://discord.gg/MOCKDISCORDINVITE");
    expect(discordDmCalls[0].text).toContain("Discord");

    // Email(platform 帶 discord)
    expect(readyEmailCalls.length).toBe(1);
    expect(readyEmailCalls[0].to).toBe("vip-dc-notify@test.local");
    expect(readyEmailCalls[0].platform).toBe("discord");

    const room = await getVipRoomByUserId(user.id);
    expect(room!.notifySentAt).toBeTruthy();
  });

  // ── internal API:platform 過濾 ──
  it("GET /api/v1/internal/vip-room/:userId?platform=discord 回傳 discord room", async () => {
    await seedPool("998877665544332299", "discord", "DC API");
    const user = await createUser("vip-dc-api@test.local", "pro", { discordUid: "dc_300" });
    await ensureVipRoom(user.id);

    const res = await app.inject({
      method: "GET", url: `/api/v1/internal/vip-room/${user.id}?platform=discord`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.room.platform).toBe("discord");
    expect(body.room.channelId).toBe("998877665544332299");
    expect(body.room.inviteLink).toContain("discord.gg");

    // 缺省(無 platform)→ 回第一筆(向後相容)
    const res2 = await app.inject({ method: "GET", url: `/api/v1/internal/vip-room/${user.id}` });
    expect(res2.statusCode).toBe(200);
    expect(JSON.parse(res2.body).room.platform).toBe("discord");
  });

  it("GET /api/v1/internal/vip-room/:userId?platform=telegram 但 room 是 discord → pending 語義", async () => {
    await seedPool("998877665544332210", "discord", "DC API2");
    const user = await createUser("vip-dc-api2@test.local", "pro", { discordUid: "dc_400" });
    await ensureVipRoom(user.id);

    // 該 user 是 pro(有 VIP 資格)→ 回 pending 而非 404
    const res = await app.inject({
      method: "GET", url: `/api/v1/internal/vip-room/${user.id}?platform=telegram`,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).room.status).toBe("pending");
    expect(JSON.parse(res.body).room.platform).toBeNull();
  });

  // ── admin API:platform 欄位 ──
  it("admin API: POST /vip-rooms/pool 帶 platform=discord → 寫入 + 列出含 platform", async () => {
    const adminEmail = "vip-dc-admin@test.local";
    await app.inject({
      method: "POST", url: "/api/v1/applications",
      payload: { email: adminEmail, password: "TestPass!2026", name: "DC Pool Admin" },
    });
    createdEmails.push(adminEmail);
    await db.update(users).set({ status: "approved", emailVerified: true, role: "admin" }).where(eq(users.email, adminEmail));
    const login = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { email: adminEmail, password: "TestPass!2026" },
    });
    const tok = JSON.parse(login.body).accessToken;
    const auth = { Authorization: `Bearer ${tok}` };

    const add = await app.inject({
      method: "POST", url: "/api/v1/admin/vip-rooms/pool",
      headers: auth,
      payload: { channelId: "998877665544332201", title: "VIP-DC-01", platform: "discord" },
    });
    expect(add.statusCode).toBe(200);
    const addBody = JSON.parse(add.body);
    expect(addBody.ok).toBe(true);
    expect(addBody.group.platform).toBe("discord");
    expect(addBody.group.title).toBe("VIP-DC-01");
    expect(addBody.stats.available).toBe(1);

    const list = await app.inject({ method: "GET", url: "/api/v1/admin/vip-rooms/pool", headers: auth });
    expect(list.statusCode).toBe(200);
    const groups = JSON.parse(list.body).groups;
    const dc = groups.find((g: any) => g.channelId === "998877665544332201");
    expect(dc).toBeDefined();
    expect(dc.platform).toBe("discord");
    expect(dc.status).toBe("available");
  });
})
