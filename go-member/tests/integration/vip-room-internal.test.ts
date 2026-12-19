import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { users, vipRooms } from "../../src/db/schema";
import { buildApp } from "../../src/app";
import { redis } from "../../src/db/redis";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
let proUserId: string;
let freeUserId: string;
let platinumUserId: string;

async function createUser(email: string, tier: string): Promise<string> {
  await app.inject({
    method: "POST", url: "/api/v1/applications",
    payload: { email, password: "TestPass!2026", name: "VipTest" },
  });
  const [u] = await db.update(users)
    .set({ status: "approved", emailVerified: true, membershipTier: tier, membershipExpiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000) })
    .where(eq(users.email, email))
    .returning({ id: users.id });
  return u!.id;
}

describe("VIP room internal API — pending 語義", () => {
  beforeAll(async () => {
    app = await buildApp();
    proUserId = await createUser("vip-pro@example.com", "pro");
    freeUserId = await createUser("vip-free@example.com", "free");
    platinumUserId = await createUser("vip-platinum@example.com", "platinum");
  });

  afterAll(async () => {
    await app.close();
    // 清掉測試 users + vipRooms
    for (const uid of [proUserId, freeUserId, platinumUserId]) {
      await db.delete(vipRooms).where(eq(vipRooms.userId, uid)).catch(() => {});
      await db.delete(users).where(eq(users.id, uid)).catch(() => {});
    }
  });

  it("pro user 無頻道 → 200 + status:pending", async () => {
    const res = await app.inject({
      method: "GET", url: `/api/v1/internal/vip-room/${proUserId}`,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.room.status).toBe("pending");
    expect(body.room.tier).toBe("pro");
    expect(body.room.channelId).toBeNull();
    // 有資格但頻道未建立 → pending(reason 說明尚未建立;不因缺 token 而 404)
    expect(body.room.reason).toContain("頻道尚未建立");
  });

  it("platinum user 無頻道 → 200 + status:pending", async () => {
    const res = await app.inject({
      method: "GET", url: `/api/v1/internal/vip-room/${platinumUserId}`,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).room.status).toBe("pending");
  });

  it("free user 無頻道 → 404 VIP_ROOM_NOT_FOUND", async () => {
    const res = await app.inject({
      method: "GET", url: `/api/v1/internal/vip-room/${freeUserId}`,
    });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe("VIP_ROOM_NOT_FOUND");
  });

  it("查詢參數版 ?userId= 也支援 pending", async () => {
    const res = await app.inject({
      method: "GET", url: `/api/v1/internal/vip-room?userId=${proUserId}`,
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).room.status).toBe("pending");
  });

  it("不存在 user → 404", async () => {
    const res = await app.inject({
      method: "GET", url: "/api/v1/internal/vip-room/00000000-0000-0000-0000-000000000000",
    });
    expect(res.statusCode).toBe(404);
  });
});
