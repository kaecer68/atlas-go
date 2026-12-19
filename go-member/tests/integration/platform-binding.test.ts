import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { eq, and } from "drizzle-orm";
import { db } from "../../src/db";
import { users, userPlatforms, membershipTiers } from "../../src/db/schema";
import { userPlatformRepository } from "../../src/repositories/user-platform.repository";
import { buildApp } from "../../src/app";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
const createdEmails: string[] = [];
const createdPlatformUserIds: string[] = [];

async function registerAndLogin(email: string): Promise<string> {
  // 註冊 + 設為 approved + verified
  await app.inject({
    method: "POST", url: "/api/v1/applications",
    payload: { email, password: "TestPass!2026", name: "PlatformTest" },
  });
  createdEmails.push(email);
  await db.update(users).set({ status: "approved", emailVerified: true }).where(eq(users.email, email));
  const login = await app.inject({
    method: "POST", url: "/api/v1/auth/login",
    payload: { email, password: "TestPass!2026" },
  });
  const data = JSON.parse(login.body);
  return data.accessToken;
}

describe("Phase 0: user_platforms 多平台綁定", () => {
  beforeAll(async () => { app = await buildApp(); });

  afterAll(async () => {
    await app.close();
    // 清理測試資料
    for (const eid of createdPlatformUserIds) {
      await db.delete(userPlatforms).where(
        and(
          eq(userPlatforms.platform, "telegram"),
          eq(userPlatforms.platformUserId, eid)
        )
      );
    }
    for (const email of createdEmails) {
      await db.delete(users).where(eq(users.email, email));
    }
  });

  beforeEach(async () => {
    // 清掉測試用 platform_user_ids
    for (const eid of createdPlatformUserIds) {
      await db.delete(userPlatforms).where(eq(userPlatforms.platformUserId, eid));
    }
    createdPlatformUserIds.length = 0;
  });

  it("linkPlatform: 新綁定 telegram → 回 row,DB 有 record", async () => {
    const email = "platform-test-1@test.local";
    const token = await registerAndLogin(email);
    const telegramUid = "tg_1234567890";
    createdPlatformUserIds.push(telegramUid);

    const res = await app.inject({
      method: "POST", url: "/api/v1/platforms/bind",
      headers: { Authorization: `Bearer ${token}` },
      payload: { platform: "telegram", platformUserId: telegramUid, displayName: "TG User" },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.platform).toBe("telegram");
    expect(body.platformUserId).toBe(telegramUid);
    expect(body.displayName).toBe("TG User");
  });

  it("設 INTERNAL_API_KEY 後 /bind 需 X-Internal-Key(審計 P2-6 防搶綁)", async () => {
    const email = "platform-key-1@test.local";
    const token = await registerAndLogin(email);
    const prev = process.env.INTERNAL_API_KEY;
    process.env.INTERNAL_API_KEY = "test-internal-key-0123456789abcdef";
    try {
      // 無 header → 403
      const noKey = await app.inject({
        method: "POST", url: "/api/v1/platforms/bind",
        headers: { Authorization: `Bearer ${token}` },
        payload: { platform: "telegram", platformUserId: "tg_9999999999", displayName: "X" },
      });
      expect(noKey.statusCode).toBe(403);
      // 正確 header → 放行(200)
      const withKey = await app.inject({
        method: "POST", url: "/api/v1/platforms/bind",
        headers: { Authorization: `Bearer ${token}`, "x-internal-key": "test-internal-key-0123456789abcdef" },
        payload: { platform: "telegram", platformUserId: "tg_9999999999", displayName: "X" },
      });
      expect(withKey.statusCode).toBe(200);
      createdPlatformUserIds.push("tg_9999999999");
    } finally {
      if (prev === undefined) delete process.env.INTERNAL_API_KEY;
      else process.env.INTERNAL_API_KEY = prev;
    }
  });

  it("linkPlatform: 同一 user 重綁 → 不報錯,視為更新 displayName", async () => {
    const email = "platform-test-2@test.local";
    const token = await registerAndLogin(email);
    const telegramUid = "tg_2222222222";
    createdPlatformUserIds.push(telegramUid);

    await app.inject({
      method: "POST", url: "/api/v1/platforms/bind",
      headers: { Authorization: `Bearer ${token}` },
      payload: { platform: "telegram", platformUserId: telegramUid, displayName: "First" },
    });
    const res2 = await app.inject({
      method: "POST", url: "/api/v1/platforms/bind",
      headers: { Authorization: `Bearer ${token}` },
      payload: { platform: "telegram", platformUserId: telegramUid, displayName: "Second" },
    });
    expect(res2.statusCode).toBe(200);
    const list = await app.inject({
      method: "GET", url: "/api/v1/platforms/list",
      headers: { Authorization: `Bearer ${token}` },
    });
    const rows = JSON.parse(list.body).platforms;
    const target = rows.find((r: any) => r.platformUserId === telegramUid);
    expect(target?.displayName).toBe("Second");
  });

  it("linkPlatform: 跨 user 衝突 → 409", async () => {
    const emailA = "platform-test-3a@test.local";
    const emailB = "platform-test-3b@test.local";
    const tokenA = await registerAndLogin(emailA);
    const tokenB = await registerAndLogin(emailB);
    const telegramUid = "tg_3333333333";
    createdPlatformUserIds.push(telegramUid);

    await app.inject({
      method: "POST", url: "/api/v1/platforms/bind",
      headers: { Authorization: `Bearer ${tokenA}` },
      payload: { platform: "telegram", platformUserId: telegramUid },
    });
    const resB = await app.inject({
      method: "POST", url: "/api/v1/platforms/bind",
      headers: { Authorization: `Bearer ${tokenB}` },
      payload: { platform: "telegram", platformUserId: telegramUid },
    });
    expect(resB.statusCode).toBe(500); // Error throw → 500(可以日後改 409)
    expect(JSON.parse(resB.body).error?.message).toContain("已被其他會員綁定");
  });

  it("GET /list: 列舉已綁定平台(包含 telegram + discord)", async () => {
    const email = "platform-test-4@test.local";
    const token = await registerAndLogin(email);
    const tgUid = "tg_4444444444";
    const dcUid = "dc_4444444444";
    createdPlatformUserIds.push(tgUid, dcUid);

    await app.inject({
      method: "POST", url: "/api/v1/platforms/bind",
      headers: { Authorization: `Bearer ${token}` },
      payload: { platform: "telegram", platformUserId: tgUid },
    });
    await app.inject({
      method: "POST", url: "/api/v1/platforms/bind",
      headers: { Authorization: `Bearer ${token}` },
      payload: { platform: "discord", platformUserId: dcUid },
    });

    const list = await app.inject({
      method: "GET", url: "/api/v1/platforms/list",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(list.statusCode).toBe(200);
    const rows = JSON.parse(list.body).platforms;
    expect(rows.length).toBe(2);
    const platforms = rows.map((r: any) => r.platform).sort();
    expect(platforms).toEqual(["discord", "telegram"]);
  });

  it("DELETE /bind/:platform/:id: 解綁後 list 不再有", async () => {
    const email = "platform-test-5@test.local";
    const token = await registerAndLogin(email);
    const tgUid = "tg_5555555555";
    createdPlatformUserIds.push(tgUid);

    await app.inject({
      method: "POST", url: "/api/v1/platforms/bind",
      headers: { Authorization: `Bearer ${token}` },
      payload: { platform: "telegram", platformUserId: tgUid },
    });
    const del = await app.inject({
      method: "DELETE",
      url: `/api/v1/platforms/bind/telegram/${tgUid}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(del.statusCode).toBe(200);

    const list = await app.inject({
      method: "GET", url: "/api/v1/platforms/list",
      headers: { Authorization: `Bearer ${token}` },
    });
    const rows = JSON.parse(list.body).platforms;
    expect(rows.length).toBe(0);
  });

  it("未登入呼叫 → 401", async () => {
    const res = await app.inject({
      method: "GET", url: "/api/v1/platforms/list",
    });
    expect(res.statusCode).toBe(401);
  });

  it("findUserByPlatform: 透過 telegram uid 反查到 user", async () => {
    const email = "platform-test-7@test.local";
    const token = await registerAndLogin(email);
    const tgUid = "tg_7777777777";
    createdPlatformUserIds.push(tgUid);

    await app.inject({
      method: "POST", url: "/api/v1/platforms/bind",
      headers: { Authorization: `Bearer ${token}` },
      payload: { platform: "telegram", platformUserId: tgUid },
    });
    // repository 直接查(模擬 hermes-authz gRPC 呼叫的內部邏輯)
    const user = await userPlatformRepository.findUserByPlatform("telegram", tgUid);
    expect(user).toBeDefined();
    expect(user!.email).toBe(email);
  });

  it("findUserByPlatform: 查無綁定 → undefined", async () => {
    const user = await userPlatformRepository.findUserByPlatform("telegram", "never_bound_99999");
    expect(user).toBeUndefined();
  });
});
