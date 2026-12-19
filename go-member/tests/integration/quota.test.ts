import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { users } from "../../src/db/schema";
import { quotaService } from "../../src/services/quota.service";
import { buildApp } from "../../src/app";
import { redis } from "../../src/db/redis";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;

describe("Phase 4: Quota 服務(A2 群組發言 + A5 MCP 配額)", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    // 清理測試 keys
    const keys = await redis.keys("mcp:daily:test-*");
    if (keys.length > 0) await redis.del(...keys);
    const ckeys = await redis.keys("chat:weekly:test-*");
    if (ckeys.length > 0) await redis.del(...ckeys);
  });

  describe("quota route — tier 由 DB 解析,不信任呼叫方自報(審計 S1-4)", () => {
    it("platinum 用戶自報 tier=free → 伺服器解析 platinum(無限額度)", async () => {
      const [user] = await db.insert(users).values({
        email: `quota-route-plat-${Date.now()}@test.local`,
        passwordHash: "x",
        name: "Quota Plat",
        status: "approved",
        emailVerified: true,
        membershipTier: "platinum" as any,
        membershipExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        loginAttempts: 0,
      }).returning();
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/internal/quota/mcp/record",
        payload: { userId: user.id, tier: "free" }, // 惡意自報 free → 應被無視
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.allowed).toBe(true);
      expect(body.quota.tier).toBe("platinum");
      expect(body.quota.limit).toBe(-1); // 無限
      await db.delete(users).where(eq(users.id, user.id));
    });

    it("free 用戶自報 tier=platinum → 伺服器解析 free(額度 20)", async () => {
      const [user] = await db.insert(users).values({
        email: `quota-route-free-${Date.now()}@test.local`,
        passwordHash: "x",
        name: "Quota Free",
        status: "approved",
        emailVerified: true,
        membershipTier: "free" as any,
        loginAttempts: 0,
      }).returning();
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/internal/quota/mcp/record",
        payload: { userId: user.id, tier: "platinum" }, // 惡意自報 platinum → 應被無視
      });
      const body = JSON.parse(res.body);
      expect(body.quota.tier).toBe("free");
      expect(body.quota.limit).toBe(20);
      await db.delete(users).where(eq(users.id, user.id));
    });

    it("過期 platinum 用戶 → 解析為 free", async () => {
      const [user] = await db.insert(users).values({
        email: `quota-route-exp-${Date.now()}@test.local`,
        passwordHash: "x",
        name: "Quota Exp",
        status: "approved",
        emailVerified: true,
        membershipTier: "platinum" as any,
        membershipExpiresAt: new Date(Date.now() - 1000),
        loginAttempts: 0,
      }).returning();
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/internal/quota/mcp/record",
        payload: { userId: user.id, tier: "platinum" },
      });
      const body = JSON.parse(res.body);
      expect(body.quota.tier).toBe("free");
      await db.delete(users).where(eq(users.id, user.id));
    });

    it("不存在的 userId → 404", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/internal/quota/mcp/record",
        payload: { userId: "00000000-0000-0000-0000-000000000000", tier: "free" },
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe("quota route — 並發原子性(審計 S1-4)", () => {
    it("free 額度 20,並發 30 請求 → 只允許 20 個(不超賣)", async () => {
      const [user] = await db.insert(users).values({
        email: `quota-route-race-${Date.now()}@test.local`,
        passwordHash: "x",
        name: "Quota Race",
        status: "approved",
        emailVerified: true,
        membershipTier: "free" as any,
        loginAttempts: 0,
      }).returning();
      await quotaService.resetMcpQuota(user.id);
      const results = await Promise.all(
        Array.from({ length: 30 }, () =>
          app.inject({
            method: "POST",
            url: "/api/v1/internal/quota/mcp/record",
            payload: { userId: user.id },
          })
        )
      );
      const allowed = results.filter((r) => JSON.parse(r.body).allowed === true).length;
      expect(allowed).toBe(20); // 精確 20,不多不少
      await db.delete(users).where(eq(users.id, user.id));
      await quotaService.resetMcpQuota(user.id);
    });
  });

  describe("quotaService unit — MCP daily", () => {
    it("free 額度 20/日 — 第 21 次拒絕", async () => {
      const userId = "test-mcp-free";
      await quotaService.resetMcpQuota(userId);
      // 連 20 次都允許
      for (let i = 0; i < 20; i++) {
        const r = await quotaService.recordMcpCall(userId, "free");
        expect(r.allowed).toBe(true);
      }
      // 第 21 次拒絕
      const denied = await quotaService.recordMcpCall(userId, "free");
      expect(denied.allowed).toBe(false);
      expect(denied.quota.used).toBe(20);
      expect(denied.quota.limit).toBe(20);
    });

    it("basic 額度 200/日", async () => {
      const userId = "test-mcp-basic";
      await quotaService.resetMcpQuota(userId);
      const r = await quotaService.recordMcpCall(userId, "basic");
      expect(r.allowed).toBe(true);
      expect(r.quota.used).toBe(1);
      expect(r.quota.limit).toBe(200);
    });

    it("pro 額度 1000/日", async () => {
      const userId = "test-mcp-pro";
      await quotaService.resetMcpQuota(userId);
      const r = await quotaService.recordMcpCall(userId, "pro");
      expect(r.allowed).toBe(true);
      expect(r.quota.limit).toBe(1000);
    });

    it("platinum 無限額度 — 任意次都允許", async () => {
      const userId = "test-mcp-platinum";
      await quotaService.resetMcpQuota(userId);
      // 試 50 次(全部放行,used 累計)
      for (let i = 0; i < 50; i++) {
        const r = await quotaService.recordMcpCall(userId, "platinum");
        expect(r.allowed).toBe(true);
      }
      const quota = await quotaService.getMcpQuota(userId, "platinum");
      expect(quota.limit).toBe(-1); // 無限 → -1
      expect(quota.remaining).toBe(-1);
      expect(quota.used).toBe(50);
    });

    it("getMcpQuota — used/limit/remaining 正確", async () => {
      const userId = "test-mcp-status";
      await quotaService.resetMcpQuota(userId);
      await quotaService.recordMcpCall(userId, "free");
      await quotaService.recordMcpCall(userId, "free");
      const q = await quotaService.getMcpQuota(userId, "free");
      expect(q.used).toBe(2);
      expect(q.limit).toBe(20);
      expect(q.remaining).toBe(18);
      expect(q.resetAt).toBeDefined();
    });
  });

  describe("quotaService unit — Chat weekly", () => {
    it("free 每週 3 則 — 第 4 則拒絕", async () => {
      const userId = "test-chat-free";
      await quotaService.resetChatQuota(userId);
      for (let i = 0; i < 3; i++) {
        const r = await quotaService.recordChatMessage(userId, "free");
        expect(r.allowed).toBe(true);
      }
      const denied = await quotaService.recordChatMessage(userId, "free");
      expect(denied.allowed).toBe(false);
      expect(denied.quota.used).toBe(3);
      expect(denied.quota.limit).toBe(3);
    });

    it("basic/pro/platinum 無限", async () => {
      const userId = "test-chat-pro";
      await quotaService.resetChatQuota(userId);
      for (let i = 0; i < 5; i++) {
        const r = await quotaService.recordChatMessage(userId, "pro");
        expect(r.allowed).toBe(true);
      }
      const q = await quotaService.getChatQuota(userId, "pro");
      expect(q.limit).toBe(-1);
      expect(q.remaining).toBe(-1);
    });
  });

  describe("REST API — GET /api/v1/internal/quota/mcp", () => {
    async function createUser(tier: string, expiresInMs?: number): Promise<string> {
      const [u] = await db.insert(users).values({
        email: `quota-rest-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@test.local`,
        passwordHash: "x",
        name: "Quota REST",
        status: "approved",
        emailVerified: true,
        membershipTier: tier as any,
        membershipExpiresAt: expiresInMs !== undefined ? new Date(Date.now() + expiresInMs) : null,
        loginAttempts: 0,
      }).returning();
      return u.id;
    }

    it("查 free 用戶狀態(tier 由 DB 解析,不送 tier)", async () => {
      const id = await createUser("free");
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/internal/quota/mcp?userId=${id}`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.tier).toBe("free");
      expect(body.limit).toBe(20);
      expect(typeof body.used).toBe("number");
      await db.delete(users).where(eq(users.id, id));
    });

    it("查 platinum — limit=-1", async () => {
      const id = await createUser("platinum", 30 * 24 * 60 * 60 * 1000);
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/internal/quota/mcp?userId=${id}`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.limit).toBe(-1);
      await db.delete(users).where(eq(users.id, id));
    });

    it("不存在的 userId → 404", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/internal/quota/mcp?userId=00000000-0000-0000-0000-000000000000",
      });
      expect(res.statusCode).toBe(404);
    });
  });

  describe("REST API — POST /api/v1/internal/quota/mcp/record", () => {
    it("記錄一次 MCP 呼叫 → allowed + quota(tier 由 DB 解析)", async () => {
      const [u] = await db.insert(users).values({
        email: `quota-record-${Date.now()}@test.local`,
        passwordHash: "x",
        name: "Quota Record",
        status: "approved",
        emailVerified: true,
        membershipTier: "basic" as any,
        loginAttempts: 0,
      }).returning();
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/internal/quota/mcp/record",
        payload: { userId: u.id },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.allowed).toBe(true);
      expect(body.quota.used).toBeGreaterThanOrEqual(1);
      expect(body.quota.tier).toBe("basic");
      await db.delete(users).where(eq(users.id, u.id));
      await quotaService.resetMcpQuota(u.id);
    });
  });

  describe("REST API — Chat quota", () => {
    it("GET /chat → 查詢(tier 由 DB 解析)", async () => {
      const [u] = await db.insert(users).values({
        email: `quota-chat-${Date.now()}@test.local`,
        passwordHash: "x",
        name: "Quota Chat",
        status: "approved",
        emailVerified: true,
        membershipTier: "free" as any,
        loginAttempts: 0,
      }).returning();
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/internal/quota/chat?userId=${u.id}`,
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.limit).toBe(3);
      await db.delete(users).where(eq(users.id, u.id));
    });

    it("POST /chat/record → free 用完 3 則後拒絕", async () => {
      const [u] = await db.insert(users).values({
        email: `quota-chat2-${Date.now()}@test.local`,
        passwordHash: "x",
        name: "Quota Chat2",
        status: "approved",
        emailVerified: true,
        membershipTier: "free" as any,
        loginAttempts: 0,
      }).returning();
      await quotaService.resetChatQuota(u.id);
      for (let i = 0; i < 3; i++) {
        const r = await app.inject({
          method: "POST",
          url: "/api/v1/internal/quota/chat/record",
          payload: { userId: u.id },
        });
        expect(r.statusCode).toBe(200);
        expect(JSON.parse(r.body).allowed).toBe(true);
      }
      const denied = await app.inject({
        method: "POST",
        url: "/api/v1/internal/quota/chat/record",
        payload: { userId: u.id },
      });
      expect(JSON.parse(denied.body).allowed).toBe(false);
      await db.delete(users).where(eq(users.id, u.id));
      await quotaService.resetChatQuota(u.id);
    });
  });
});
