import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { users, userPlatforms } from "../../src/db/schema";
import { userPlatformRepository } from "../../src/repositories/user-platform.repository";
import { buildApp } from "../../src/app";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
let adminToken: string;
let adminUserId: string;
let userToken: string;
let testUserId: string;
const createdEmails: string[] = [];

async function registerAndLogin(email: string, isAdmin = false): Promise<string> {
  await app.inject({
    method: "POST", url: "/api/v1/applications",
    payload: { email, password: "TestPass!2026", name: isAdmin ? "AdminTest" : "UserTest" },
  });
  createdEmails.push(email);
  await db.update(users)
    .set({ status: "approved", emailVerified: true, role: isAdmin ? "admin" : "user" })
    .where(eq(users.email, email));
  const login = await app.inject({
    method: "POST", url: "/api/v1/auth/login",
    payload: { email, password: "TestPass!2026" },
  });
  return JSON.parse(login.body).accessToken;
}

describe("Admin: 平台綁定管理", () => {
  beforeAll(async () => {
    app = await buildApp();

    adminToken = await registerAndLogin("admin-bind-test@example.com", true);
    const u = await db.select().from(users).where(eq(users.email, "admin-bind-test@example.com")).limit(1);
    adminUserId = u[0]!.id;

    userToken = await registerAndLogin("user-bind-test@example.com");
    const u2 = await db.select().from(users).where(eq(users.email, "user-bind-test@example.com")).limit(1);
    testUserId = u2[0]!.id;
  });

  afterAll(async () => {
    await app.close();
    for (const email of createdEmails) {
      const u = await db.select().from(users).where(eq(users.email, email)).limit(1);
      if (u[0]) {
        await db.delete(userPlatforms).where(eq(userPlatforms.userId, u[0].id));
      }
      await db.delete(users).where(eq(users.email, email));
    }
  });

  describe("GET /api/v1/admin/platforms/bindings", () => {
    it("列出所有綁定 + 分頁", async () => {
      await userPlatformRepository.linkPlatform(testUserId, "telegram", "tg_admin_test_001", "Test TG");
      await userPlatformRepository.linkPlatform(testUserId, "discord", "dc_admin_test_001", "Test DC");

      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/platforms/bindings",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.bindings).toBeDefined();
      expect(body.pagination).toBeDefined();
      const userBindings = body.bindings.filter((b: any) => b.userId === testUserId);
      expect(userBindings.length).toBe(2);
      expect(body.pagination.total).toBeGreaterThanOrEqual(2);
    });

    it("依平台過濾(telegram)", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/platforms/bindings?platform=telegram",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.bindings.every((b: any) => b.platform === "telegram")).toBe(true);
    });

    it("依 email 搜尋", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/platforms/bindings?search=user-bind",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.bindings.every((b: any) => b.email.includes("user-bind"))).toBe(true);
    });

    it("非 admin → 403", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/platforms/bindings",
        headers: { Authorization: `Bearer ${userToken}` },
      });
      expect(res.statusCode).toBe(403);
    });

    it("未登入 → 401", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/platforms/bindings",
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe("GET /api/v1/admin/platforms/bindings/stats", () => {
    it("回傳總綁定數 + 各平台數", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/platforms/bindings/stats",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.total).toBeGreaterThanOrEqual(2);
      expect(body.byPlatform.telegram).toBeGreaterThanOrEqual(1);
      expect(body.byPlatform.discord).toBeGreaterThanOrEqual(1);
      expect(typeof body.byPlatform.line).toBe("number");
    });

    it("非 admin → 403", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/platforms/bindings/stats",
        headers: { Authorization: `Bearer ${userToken}` },
      });
      expect(res.statusCode).toBe(403);
    });
  });

  describe("DELETE /api/v1/admin/platforms/bind/:userId/:platform/:platformUserId", () => {
    it("admin 強制解除綁定", async () => {
      await userPlatformRepository.linkPlatform(testUserId, "telegram", "tg_admin_del_001", "To Delete");

      const res = await app.inject({
        method: "DELETE",
        url: `/api/v1/admin/platforms/bind/${testUserId}/telegram/${encodeURIComponent("tg_admin_del_001")}`,
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).ok).toBe(true);

      const check = await db.select().from(userPlatforms).where(eq(userPlatforms.userId, testUserId));
      const found = check.find(c => c.platform === "telegram" && c.platformUserId === "tg_admin_del_001");
      expect(found).toBeUndefined();
    });

    it("找不到綁定 → 404", async () => {
      const res = await app.inject({
        method: "DELETE",
        url: `/api/v1/admin/platforms/bind/${testUserId}/telegram/nonexistent_id`,
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(404);
    });

    it("無效平台 → 400", async () => {
      const res = await app.inject({
        method: "DELETE",
        url: `/api/v1/admin/platforms/bind/${testUserId}/invalid_platform/x`,
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(400);
    });

    it("非 admin → 403", async () => {
      const res = await app.inject({
        method: "DELETE",
        url: `/api/v1/admin/platforms/bind/${testUserId}/telegram/x`,
        headers: { Authorization: `Bearer ${userToken}` },
      });
      expect(res.statusCode).toBe(403);
    });
  });
});
