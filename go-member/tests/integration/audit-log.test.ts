import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users, adminAuditLogs } from "../../src/db/schema";
import { eq, and, inArray } from "drizzle-orm";
import { hashPassword } from "../../src/utils/crypto";
import type { FastifyInstance } from "fastify";

// 管理操作審計日誌(審計 P2-12):ban/unban/user.update/order.confirm 都要寫入
let app: FastifyInstance;
const createdEmails: string[] = [];

async function createUser(email: string, role = "user"): Promise<string> {
  const passwordHash = await hashPassword("TestPass123!");
  const [u] = await db.insert(users).values({
    email, passwordHash, name: "Audit Test", status: "approved", emailVerified: true,
    loginAttempts: 0, role: role as any,
  }).returning();
  createdEmails.push(email);
  return u.id;
}

async function login(email: string): Promise<string> {
  const res = await app.inject({
    method: "POST", url: "/api/v1/auth/login",
    payload: { email, password: "TestPass123!" },
  });
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body).accessToken;
}

describe("Admin audit log (P2-12)", () => {
  beforeAll(async () => { app = await buildApp(); });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length) await db.delete(users).where(inArray(users.email, createdEmails));
    // 清測試 audit logs(以 actor 或 target 識別)
    await db.delete(adminAuditLogs).where(eq(adminAuditLogs.actorEmail, "audit-admin@test.local"));
  });

  it("ban 用戶 → 寫入 audit log", async () => {
    const adminId = await createUser("audit-admin@test.local", "admin");
    const targetId = await createUser("audit-target-ban@test.local");
    const token = await login("audit-admin@test.local");

    const res = await app.inject({
      method: "POST", url: `/api/v1/admin/users/${targetId}/ban`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { reason: "audit test" },
    });
    expect(res.statusCode).toBe(200);

    const logs = await db.select().from(adminAuditLogs).where(and(eq(adminAuditLogs.action, "user.ban"), eq(adminAuditLogs.targetId, targetId))).limit(5);
    const mine = logs[0];
    expect(mine).toBeDefined();
    expect(mine!.actorUserId).toBe(adminId);
    expect(mine!.actorEmail).toBe("audit-admin@test.local");
    expect((mine!.afterData as any).banned).toBe(true);
  });

  it("unban 用戶 → 寫入 audit log", async () => {
    const targetId = await createUser("audit-target-unban@test.local");
    const token = await login("audit-admin@test.local");
    // 先 ban
    await app.inject({
      method: "POST", url: `/api/v1/admin/users/${targetId}/ban`,
      headers: { Authorization: `Bearer ${token}` }, payload: { reason: "x" },
    });
    const res = await app.inject({
      method: "POST", url: `/api/v1/admin/users/${targetId}/unban`,
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const logs = await db.select().from(adminAuditLogs).where(eq(adminAuditLogs.action, "user.unban"));
    expect(logs.some((l) => l.targetId === targetId)).toBe(true);
  });

  it("PATCH 用戶 role/tier → 寫入 audit log(before/after)", async () => {
    const targetId = await createUser("audit-target-patch@test.local");
    const token = await login("audit-admin@test.local");
    const res = await app.inject({
      method: "PATCH", url: `/api/v1/admin/users/${targetId}`,
      headers: { Authorization: `Bearer ${token}` },
      payload: { role: "admin", membershipTier: "pro" },
    });
    expect(res.statusCode).toBe(200);
    const logs = await db.select().from(adminAuditLogs).where(eq(adminAuditLogs.action, "user.update"));
    const mine = logs.find((l) => l.targetId === targetId);
    expect(mine).toBeDefined();
    expect((mine!.beforeData as any).role).toBe("user");
    expect((mine!.afterData as any).role).toBe("admin");
    expect((mine!.afterData as any).membershipTier).toBe("pro");
  });

  it("GET /api/v1/admin/audit-logs 可查詢", async () => {
    const token = await login("audit-admin@test.local");
    const res = await app.inject({
      method: "GET", url: "/api/v1/admin/audit-logs?action=user.ban",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(Array.isArray(body.logs)).toBe(true);
    expect(body.pagination.total).toBeGreaterThanOrEqual(1);
  });
});
