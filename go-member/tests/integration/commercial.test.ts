import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users, orders, membershipTiers } from "../../src/db/schema";
import { eq, inArray } from "drizzle-orm";
import { seedMembershipTiers } from "../../src/db/seed";
import { resolveAccessTokenPayload } from "../../src/services/user.service";
import { calculateAmount, CYCLE_DAYS } from "../../src/services/payment.service";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
const createdEmails: string[] = [];

async function registerUser(email: string): Promise<{ id: string; token: string }> {
  const reg = await app.inject({
    method: "POST", url: "/api/v1/applications",
    payload: { email, password: "TestPass123!", name: "Test" },
  });
  expect(reg.statusCode).toBe(201);
  createdEmails.push(email);
  const login = await app.inject({
    method: "POST", url: "/api/v1/auth/login",
    payload: { email, password: "TestPass123!" },
  });
  const body = JSON.parse(login.body);
  return { id: body.user?.id || (await db.select().from(users).where(eq(users.email, email)).limit(1))[0].id, token: body.accessToken };
}

describe("Commercial: A1 displayName / A3 trial / A4 manual payment", () => {
  beforeAll(async () => {
    app = await buildApp();
    await seedMembershipTiers();
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  // ─── A1: displayName ───
  it("A1: seed has displayName (一般觀眾/白銀/黃金/尊榮)", async () => {
    const tiers = await db.select().from(membershipTiers).orderBy(membershipTiers.sortOrder);
    const names = Object.fromEntries(tiers.map(t => [t.tierId, t.displayName]));
    expect(names).toEqual({ free: "一般觀眾", basic: "白銀", pro: "黃金", platinum: "尊榮" });
  });

  // ─── A3: trial ───
  it("A3: 註冊自動獲得 7 天試用(trialEndsAt ~ +7天)", async () => {
    const { id } = await registerUser("trial-a3@test.local");
    const user = await db.select().from(users).where(eq(users.id, id)).limit(1);
    expect(user[0].trialEndsAt).toBeTruthy();
    const days = (user[0].trialEndsAt!.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(6);
    expect(days).toBeLessThan(8);
  });

  it("A3: trial 期間 token tier=basic(白銀體驗)", async () => {
    const { id } = await registerUser("trial-token@test.local");
    const user = await db.select().from(users).where(eq(users.id, id)).limit(1);
    const payload = resolveAccessTokenPayload(user[0]);
    expect(payload.tier).toBe("basic"); // trial → basic
  });

  it("A3: trial 過期後 token tier=free", async () => {
    const { id } = await registerUser("trial-expired@test.local");
    await db.update(users).set({ trialEndsAt: new Date("2020-01-01") }).where(eq(users.id, id));
    const user = await db.select().from(users).where(eq(users.id, id)).limit(1);
    const payload = resolveAccessTokenPayload(user[0]);
    expect(payload.tier).toBe("free");
  });

  // ─── A4: 週期金額 ───
  it("A4: 週期金額 monthly=月費, quarterly=3個月, yearly=10個月", async () => {
    expect(await calculateAmount("basic", "none", "monthly")).toBe(300);
    expect(await calculateAmount("pro", "none", "monthly")).toBe(600);
    expect(await calculateAmount("basic", "none", "quarterly")).toBe(900); // 3 個月費用,無折扣
    expect(await calculateAmount("pro", "none", "quarterly")).toBe(1800);
    expect(await calculateAmount("basic", "none", "yearly")).toBe(3000); // 10 個月
    expect(await calculateAmount("pro", "none", "yearly")).toBe(6000);
    expect(CYCLE_DAYS).toEqual({ monthly: 30, quarterly: 90, yearly: 365 });
  });

  it("A4: checkout manual 回傳收款指引 + quarterly 金額", async () => {
    const { token } = await registerUser("pay-quarterly@test.local");
    const res = await app.inject({
      method: "POST", url: "/api/v1/payments/checkout",
      headers: { Authorization: `Bearer ${token}` },
      payload: { tier: "pro", cycle: "quarterly", paymentMethod: "bank_transfer" },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.mode).toBe("manual");
    expect(body.amount).toBe(1800); // pro quarterly = 600 * 3
    expect(body.cycle).toBe("quarterly");
  });

  // ─── A4: checkout 人工對帳 ───
  it("A4: checkout manual 回傳收款指引 + yearly 金額", async () => {
    const { token } = await registerUser("pay-manual@test.local");
    const res = await app.inject({
      method: "POST", url: "/api/v1/payments/checkout",
      headers: { Authorization: `Bearer ${token}` },
      payload: { tier: "pro", cycle: "yearly", paymentMethod: "bank_transfer" },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.mode).toBe("manual");
    expect(body.amount).toBe(6000); // pro yearly
    expect(body.cycle).toBe("yearly");
    expect(body.paymentMethod).toBe("bank_transfer");
    expect(body.instructions).toBeTruthy();
  });

  // ─── A4: admin confirm 收款 → tier 開通 ───
  it("A4: admin confirm 收款 → 訂單 paid + 用戶 tier 開通", async () => {
    const { token, id: userId } = await registerUser("pay-confirm@test.local");
    // 建訂單
    const co = await app.inject({
      method: "POST", url: "/api/v1/payments/checkout",
      headers: { Authorization: `Bearer ${token}` },
      payload: { tier: "basic", cycle: "monthly" },
    });
    const order = JSON.parse(co.body);
    const orderRow = await db.select().from(orders).where(eq(orders.merchantOrderNo, order.merchantOrderNo)).limit(1);
    expect(orderRow[0].status).toBe("pending");

    // admin 確認收款(需 admin token)
    const { token: adminToken } = await registerUser("pay-admin@test.local");
    await db.update(users).set({ role: "admin" }).where(eq(users.email, "pay-admin@test.local"));

    const confirm = await app.inject({
      method: "POST", url: `/api/v1/admin/orders/${orderRow[0].id}/confirm`,
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(confirm.statusCode).toBe(200);
    const confirmBody = JSON.parse(confirm.body);
    expect(confirmBody.order.status).toBe("paid");

    // 用戶 tier 開通
    const user = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    expect(user[0].membershipTier).toBe("basic");
    expect(user[0].membershipExpiresAt).toBeTruthy();
    // trial 已清除(轉正式付費)
    expect(user[0].trialEndsAt).toBeNull();
  });
});
