import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users, orders } from "../../src/db/schema";
import { eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { applyPaidTier, computeTradeSha } from "../../src/services/payment.service";

let app: FastifyInstance;
const createdEmails: string[] = [];

async function registerUser(email: string): Promise<{ id: string; token: string }> {
  const reg = await app.inject({
    method: "POST", url: "/api/v1/applications",
    payload: { email, password: "TestPass123!", name: "Payment E2E" },
  });
  expect(reg.statusCode).toBe(201);
  createdEmails.push(email);
  const login = await app.inject({
    method: "POST", url: "/api/v1/auth/login",
    payload: { email, password: "TestPass123!" },
  });
  expect(login.statusCode).toBe(200);
  const body = JSON.parse(login.body);
  const userId = body.user?.id || (await db.select().from(users).where(eq(users.email, email)).limit(1))[0].id;
  return { id: userId, token: body.accessToken };
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
}

describe("Payment activation E2E (admin 收款 → 會員切換 → token claim)", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  it("applyPaidTier: platinum+premium monthly → 開通 tier/mcpPlan/mcpExpiresAt & 續費疊加", async () => {
    const { id: userId } = await registerUser("e2e-apply-stack@test.local");
    // 先給一個未來的到期日(模擬續費 → 疊加不中斷)
    // 注意:membership + mcp add-on 都要設,才能驗證「兩者都從現有到期日疊加」
    const existing = new Date();
    existing.setDate(existing.getDate() + 10);
    await db.update(users).set({
      membershipExpiresAt: existing,
      mcpExpiresAt: existing,
    }).where(eq(users.id, userId));
    const paidAt = new Date();
    await applyPaidTier(userId, "platinum", paidAt, "monthly", "premium");

    const user = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    expect(user[0].membershipTier).toBe("platinum");
    expect(user[0].mcpPlan).toBe("premium");
    // 從現有到期日(+10日)疊加一個月 → 約 +40 日
    const days = (user[0].membershipExpiresAt!.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(36);
    expect(days).toBeLessThan(42);
    const mcpDays = (user[0].mcpExpiresAt!.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    expect(mcpDays).toBeGreaterThan(36);
    expect(mcpDays).toBeLessThan(42);
    expect(user[0].trialEndsAt).toBeNull();
  });

  it("applyPaidTier: yearly → +365 天;無到期日 → 從付費當下起算", async () => {
    const { id: userId } = await registerUser("e2e-apply-yearly@test.local");
    const paidAt = new Date();
    await applyPaidTier(userId, "pro", paidAt, "yearly", "none");
    const user = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    expect(user[0].membershipTier).toBe("pro");
    expect(user[0].mcpPlan).toBe("none");
    const days = (user[0].membershipExpiresAt!.getTime() - paidAt.getTime()) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(364);
    expect(days).toBeLessThan(366);
  });

  it("applyPaidTier: quarterly → +90 天(疊加用 CYCLE_DAYS=90)", async () => {
    const { id: userId } = await registerUser("e2e-apply-quarterly@test.local");
    const paidAt = new Date();
    await applyPaidTier(userId, "pro", paidAt, "quarterly", "none");
    const user = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    expect(user[0].membershipTier).toBe("pro");
    const days = (user[0].membershipExpiresAt!.getTime() - paidAt.getTime()) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(89);
    expect(days).toBeLessThan(91);
  });

  it("NewebPay: computeTradeSha 符合 spec(sha256(key&info&iv) 大寫)且 tamper 改變結果", () => {
    const sha = computeTradeSha("HASHKEY", "TRADEINFO", "HASHIV");
    expect(sha).toMatch(/^[0-9A-F]{64}$/);
    const sha2 = computeTradeSha("HASHKEY", "TRADEINFO_TAMPERED", "HASHIV");
    expect(sha2).not.toBe(sha);
  });

  it("E2E: checkout platinum+premium → admin 確認收款 → users 切換 + token claim tier=platinum/mcpPlan=premium", async () => {
    const { token, id: userId } = await registerUser("e2e-full@test.local");
    const user0 = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    expect(user0[0].membershipTier).toBe("free");

    // checkout platinum + premium mcp add-on(差額 3300)
    const co = await app.inject({
      method: "POST", url: "/api/v1/payments/checkout",
      headers: { Authorization: `Bearer ${token}` },
      payload: { tier: "platinum", mcpPlan: "premium", cycle: "monthly", paymentMethod: "bank_transfer" },
    });
    expect(co.statusCode).toBe(200);
    const coBody = JSON.parse(co.body);
    expect(coBody.amount).toBe(1200 + 3300); // platinum 1200 + premium add-on 3300
    expect(coBody.mcpPlan).toBe("premium");

    const orderRow = await db.select().from(orders).where(eq(orders.merchantOrderNo, coBody.merchantOrderNo)).limit(1);
    expect(orderRow[0].status).toBe("pending");

    // admin 確認收款
    await registerUser("e2e-admin@test.local");
    await db.update(users).set({ role: "admin" }).where(eq(users.email, "e2e-admin@test.local"));
    const adminLogin = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { email: "e2e-admin@test.local", password: "TestPass123!" },
    });
    const adminBody = JSON.parse(adminLogin.body);
    const confirm = await app.inject({
      method: "POST", url: `/api/v1/admin/orders/${orderRow[0].id}/confirm`,
      headers: { Authorization: `Bearer ${adminBody.accessToken}` },
    });
    expect(confirm.statusCode).toBe(200);

    // users 已切換
    const user = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    expect(user[0].membershipTier).toBe("platinum");
    expect(user[0].mcpPlan).toBe("premium");
    expect(user[0].membershipExpiresAt).toBeTruthy();
    expect(user[0].mcpExpiresAt).toBeTruthy();

    // 重新登入拿 accessToken → decode claim
    const login = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { email: "e2e-full@test.local", password: "TestPass123!" },
    });
    const loginBody = JSON.parse(login.body);
    expect(loginBody.accessToken).toBeTruthy();
    const payload = decodeJwtPayload(loginBody.accessToken);
    expect(payload.sub).toBe(userId);
    expect(payload.tier).toBe("platinum");
    expect(payload.mcpPlan).toBe("premium");
    expect(payload.membershipExpiresAt).toBeTruthy();
    expect(new Date(payload.membershipExpiresAt as string).getTime()).toBeGreaterThan(Date.now());

    // 對接用 token 樣本(main agent 拿去 atlas 驗 pro)
    // eslint-disable-next-line no-console
    console.log("E2E_ACCESS_TOKEN_SAMPLE=" + loginBody.accessToken);
    // eslint-disable-next-line no-console
    console.log("E2E_ACCESS_TOKEN_PAYLOAD=" + JSON.stringify(payload));
  });

  it("admin manual 開通: PATCH /users/:id 設 platinum + mcpPlan + 到期日", async () => {
    const { id: userId } = await registerUser("e2e-manual-mcp@test.local");
    await registerUser("e2e-manual-admin@test.local");
    await db.update(users).set({ role: "admin" }).where(eq(users.email, "e2e-manual-admin@test.local"));
    const adminLogin = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { email: "e2e-manual-admin@test.local", password: "TestPass123!" },
    });
    const adminBody = JSON.parse(adminLogin.body);

    const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const mcpExpires = new Date(Date.now() + 45 * 24 * 60 * 60 * 1000);

    const patch = await app.inject({
      method: "PATCH", url: `/api/v1/admin/users/${userId}`,
      headers: { Authorization: `Bearer ${adminBody.accessToken}` },
      payload: {
        membershipTier: "platinum",
        mcpPlan: "advanced",
        membershipExpiresAt: expires.toISOString(),
        mcpExpiresAt: mcpExpires.toISOString(),
      },
    });
    expect(patch.statusCode).toBe(200);

    const user = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    expect(user[0].membershipTier).toBe("platinum");
    expect(user[0].mcpPlan).toBe("advanced");
    expect(user[0].membershipExpiresAt!.getTime()).toBeCloseTo(expires.getTime(), -5);
    expect(user[0].mcpExpiresAt!.getTime()).toBeCloseTo(mcpExpires.getTime(), -5);
  });
});
