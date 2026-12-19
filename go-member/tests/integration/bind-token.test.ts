import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../../src/db";
import { users, userPlatforms } from "../../src/db/schema";
import { bindTokenService } from "../../src/services/bind-token.service";
import { userPlatformRepository } from "../../src/repositories/user-platform.repository";
import { buildApp } from "../../src/app";
import { redis } from "../../src/db/redis";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
const createdEmails: string[] = [];

async function clearBindTokens() {
  const keys = await redis.keys("bind-token:*");
  if (keys.length > 0) await redis.del(...keys);
}

async function registerAndLogin(email: string): Promise<string> {
  await app.inject({
    method: "POST", url: "/api/v1/applications",
    payload: { email, password: "TestPass!2026", name: "BindTokenTest" },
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

describe("Phase 3: 平台綁定 token API", () => {
  beforeAll(async () => {
    app = await buildApp();
    await clearBindTokens();
  });

  afterAll(async () => {
    await app.close();
    await clearBindTokens();
    // 清理 users + 產生的 platform rows
    for (const email of createdEmails) {
      const u = await db.select().from(users).where(eq(users.email, email)).limit(1);
      if (u[0]) {
        await db.delete(userPlatforms).where(eq(userPlatforms.userId, u[0].id));
      }
      await db.delete(users).where(eq(users.email, email));
    }
  });

  describe("bindTokenService unit", () => {
    it("create → 產生 token + 寫入 Redis(TTL ~5 分鐘)", async () => {
      const u = await db.select().from(users).limit(1);
      const userId = u[0]?.id || "test-user-id";
      const { token, expiresAt } = await bindTokenService.create(userId);
      expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now() + 4 * 60 * 1000);

      const peek = await bindTokenService.peek(token);
      expect(peek?.userId).toBe(userId);
      expect(peek?.ttlSeconds).toBeGreaterThan(4 * 60);
    });

    it("redeem → 一次性,回傳 userId 後 token 失效", async () => {
      const u = await db.select().from(users).limit(1);
      const userId = u[0]?.id || "test-user-id";
      const { token } = await bindTokenService.create(userId);

      const first = await bindTokenService.redeem(token);
      expect(first).toBe(userId);

      // 第二次 redeem 應回傳 null
      const second = await bindTokenService.redeem(token);
      expect(second).toBeNull();
    });

    it("redeem 無效 token → null", async () => {
      const result = await bindTokenService.redeem("nonexistent-token-xxx");
      expect(result).toBeNull();
    });

    it("peek 過期 token → null", async () => {
      // TTL 1 秒
      const u = await db.select().from(users).limit(1);
      const { token } = await bindTokenService.create(u[0]?.id || "x", 1);
      await new Promise((r) => setTimeout(r, 1100));
      const peek = await bindTokenService.peek(token);
      expect(peek).toBeNull();
    });
  });

  describe("POST /api/v1/platforms/bind-token", () => {
    it("已登入 → 拿到 token + deep links", async () => {
      const token = await registerAndLogin("bind-token-1@test.local");
      const res = await app.inject({
        method: "POST", url: "/api/v1/platforms/bind-token",
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(body.expiresAt).toBeDefined();
      expect(body.deepLinks.telegram).toContain(body.token);
      expect(body.deepLinks.discord).toBe("/bind/discord");
      expect(body.instructions.telegram).toContain("Telegram");
    });

    it("未登入 → 401", async () => {
      const res = await app.inject({
        method: "POST", url: "/api/v1/platforms/bind-token",
      });
      expect(res.statusCode).toBe(401);
    });

    it("同一 user 可同時產生多個 token", async () => {
      const token = await registerAndLogin("bind-token-multi@test.local");
      // 同時呼叫 2 次(或多平台綁定)
      const r1 = await app.inject({
        method: "POST", url: "/api/v1/platforms/bind-token",
        headers: { Authorization: `Bearer ${token}` },
      });
      const r2 = await app.inject({
        method: "POST", url: "/api/v1/platforms/bind-token",
        headers: { Authorization: `Bearer ${token}` },
      });
      const t1 = JSON.parse(r1.body).token;
      const t2 = JSON.parse(r2.body).token;
      expect(t1).not.toBe(t2);
      // 兩個都有效
      expect(await bindTokenService.peek(t1)).not.toBeNull();
      expect(await bindTokenService.peek(t2)).not.toBeNull();
    });
  });

  describe("POST /api/v1/platforms/bind-token/redeem(bot 內部 API)", () => {
    it("redeem + 綁定 telegram → 成功,user_platforms 有 row", async () => {
      const token = await registerAndLogin("bind-redeem-1@test.local");
      // 1. 產生 bind token
      const btRes = await app.inject({
        method: "POST", url: "/api/v1/platforms/bind-token",
        headers: { Authorization: `Bearer ${token}` },
      });
      const bindToken = JSON.parse(btRes.body).token;

      // 2. 模擬 bot 收到 /start bind_<token> → redeem + 綁定
      const redeemRes = await app.inject({
        method: "POST", url: "/api/v1/platforms/internal/bind-token/redeem",
        payload: {
          token: bindToken,
          platform: "telegram",
          platformUserId: "tg_redeem_test_001",
          displayName: "Telegram User",
        },
      });
      expect(redeemRes.statusCode).toBe(200);
      const body = JSON.parse(redeemRes.body);
      expect(body.ok).toBe(true);
      expect(body.platform).toBe("telegram");
      expect(body.platformUserId).toBe("tg_redeem_test_001");
      expect(body.userId).toBeDefined();

      // 3. 確認 user_platforms 有 row
      const u = await db.select().from(users).where(eq(users.email, "bind-redeem-1@test.local")).limit(1);
      const plat = await db.select().from(userPlatforms).where(eq(userPlatforms.userId, u[0]!.id)).limit(1);
      expect(plat[0].platform).toBe("telegram");
      expect(plat[0].platformUserId).toBe("tg_redeem_test_001");
    });

    it("redeem 已用 token → 失敗(已被 redeem 刪除)", async () => {
      const token = await registerAndLogin("bind-redeem-2@test.local");
      const btRes = await app.inject({
        method: "POST", url: "/api/v1/platforms/bind-token",
        headers: { Authorization: `Bearer ${token}` },
      });
      const bindToken = JSON.parse(btRes.body).token;

      // 第一次 redeem
      const r1 = await app.inject({
        method: "POST", url: "/api/v1/platforms/internal/bind-token/redeem",
        payload: { token: bindToken, platform: "telegram", platformUserId: "tg_dup_001" },
      });
      expect(r1.statusCode).toBe(200);

      // 第二次 redeem(同一 token)— 失敗
      const r2 = await app.inject({
        method: "POST", url: "/api/v1/platforms/internal/bind-token/redeem",
        payload: { token: bindToken, platform: "discord", platformUserId: "dc_dup_001" },
      });
      expect(r2.statusCode).toBe(400);
      expect(JSON.parse(r2.body).error?.message).toContain("無效或已過期");
    });

    it("redeem 無效 token → 400", async () => {
      const res = await app.inject({
        method: "POST", url: "/api/v1/platforms/internal/bind-token/redeem",
        payload: { token: "fake-token-12345", platform: "telegram", platformUserId: "tg_x" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("redeem discord → 寫入綁定", async () => {
      const token = await registerAndLogin("bind-redeem-discord@test.local");
      const btRes = await app.inject({
        method: "POST", url: "/api/v1/platforms/bind-token",
        headers: { Authorization: `Bearer ${token}` },
      });
      const bindToken = JSON.parse(btRes.body).token;

      const r = await app.inject({
        method: "POST", url: "/api/v1/platforms/internal/bind-token/redeem",
        payload: { token: bindToken, platform: "discord", platformUserId: "dc_redeem_001" },
      });
      expect(r.statusCode).toBe(200);
      expect(JSON.parse(r.body).platform).toBe("discord");
    });
  });

  describe("整合流程:完整 bot 綁定循環", () => {
    it("用戶拿 token → bot redeem → 透過 gRPC 查得到 user", async () => {
      // 1. 用戶登入
      const userToken = await registerAndLogin("bind-e2e@test.local");
      // 2. 產生 bind token
      const btRes = await app.inject({
        method: "POST", url: "/api/v1/platforms/bind-token",
        headers: { Authorization: `Bearer ${userToken}` },
      });
      const bindToken = JSON.parse(btRes.body).token;

      // 3. bot 拿到 token + from.id,redeem
      const redeemRes = await app.inject({
        method: "POST", url: "/api/v1/platforms/internal/bind-token/redeem",
        payload: { token: bindToken, platform: "telegram", platformUserId: "tg_e2e_001" },
      });
      expect(redeemRes.statusCode).toBe(200);

      // 4. hermes-authz 透過 gRPC 查 GetMembershipByPlatform(telegram, tg_e2e_001)
      const user = await userPlatformRepository.findUserByPlatform("telegram", "tg_e2e_001");
      expect(user).toBeDefined();
      expect(user!.email).toBe("bind-e2e@test.local");
    });
  });
});
