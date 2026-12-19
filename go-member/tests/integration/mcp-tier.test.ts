import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users, orders } from "../../src/db/schema";
import { eq, inArray, desc } from "drizzle-orm";
import {
  calculateAmount,
  MCP_ADDON_PRICE,
  TIER_PRICE,
  applyPaidTier,
} from "../../src/services/payment.service";
import { resolveAccessTokenPayload } from "../../src/services/user.service";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
const createdEmails: string[] = [];

async function registerAndLogin(email: string): Promise<{ token: string; userId: string }> {
  const reg = await app.inject({
    method: "POST",
    url: "/api/v1/applications",
    payload: { email, password: "TestPass123!", name: "MCP Test" },
  });
  expect(reg.statusCode).toBe(201);
  const regBody = JSON.parse(reg.body);
  createdEmails.push(email);
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { email, password: "TestPass123!" },
  });
  expect(login.statusCode).toBe(200);
  const loginBody = JSON.parse(login.body);
  return { token: loginBody.accessToken, userId: regBody.id };
}

describe("MCP tier add-on (差額制, M1 後端)", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  // ─── pricing constants ───
  it("MCP_ADDON_PRICE: basic included / advanced=1800 / premium=3300; TIER_PRICE platinum=1200", () => {
    expect(TIER_PRICE.platinum).toBe(1200);
    expect(MCP_ADDON_PRICE).toEqual({ none: 0, basic: 0, advanced: 1800, premium: 3300 });
  });

  // ─── calculateAmount 差額制 ───
  it("calculateAmount: platinum monthly base=1200, advanced=3000, premium=4500", async () => {
    expect(await calculateAmount("platinum", "none", "monthly")).toBe(1200);
    expect(await calculateAmount("platinum", "basic", "monthly")).toBe(1200); // 含在 platinum
    expect(await calculateAmount("platinum", "advanced", "monthly")).toBe(3000); // 1200+1800
    expect(await calculateAmount("platinum", "premium", "monthly")).toBe(4500); // 1200+3300
  });

  it("calculateAmount: quarterly = (base+addon)*3 (季繳 = 3 個月費用,無折扣)", async () => {
    expect(await calculateAmount("platinum", "none", "quarterly")).toBe(3600); // 1200*3
    expect(await calculateAmount("platinum", "advanced", "quarterly")).toBe(9000); // 3000*3
    expect(await calculateAmount("platinum", "premium", "quarterly")).toBe(13500); // 4500*3
    // 季繳不套用 yearly multiplier(即使 settings 的 multiplier 非 10)
    expect(await calculateAmount("platinum", "none", "quarterly")).not.toBe(12000);
  });

  it("calculateAmount: yearly = (base+addon)*10 (年繳 = 10 個月費用)", async () => {
    expect(await calculateAmount("platinum", "basic", "yearly")).toBe(12000);
    expect(await calculateAmount("platinum", "advanced", "yearly")).toBe(30000);
    expect(await calculateAmount("platinum", "premium", "yearly")).toBe(45000);
  });

  // ─── mcpPlan 僅 platinum 選購 ───
  it("calculateAmount: mcpPlan!=none + tier!=platinum → validation", async () => {
    await expect(calculateAmount("basic", "advanced", "monthly")).rejects.toThrow();
    await expect(calculateAmount("pro", "premium", "monthly")).rejects.toThrow();
  });

  it("checkout: mcpPlan on non-platinum → 400 validation", async () => {
    const { token } = await registerAndLogin("mcp-bad@test.local");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/payments/checkout",
      headers: { Authorization: `Bearer ${token}` },
      payload: { tier: "basic", mcpPlan: "advanced" },
    });
    expect(res.statusCode).toBe(400);
  });

  // ─── orders 寫入 mcpPlan ───
  it("checkout platinum advanced: order.mcpPlan + amount=3000", async () => {
    const { token } = await registerAndLogin("mcp-adv@test.local");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/payments/checkout",
      headers: { Authorization: `Bearer ${token}` },
      payload: { tier: "platinum", mcpPlan: "advanced", cycle: "monthly" },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.tier).toBe("platinum");
    expect(body.mcpPlan).toBe("advanced");
    expect(body.amount).toBe(3000);

    const order = await db.select().from(orders).where(eq(orders.merchantOrderNo, body.merchantOrderNo)).limit(1);
    expect(order[0].mcpPlan).toBe("advanced");
    expect(order[0].amount).toBe(3000);
  });

  // ─── applyPaidTier 開通 mcpPlan ───
  it("applyPaidTier: opens tier=platinum + mcpPlan + mcpExpiresAt", async () => {
    const { userId } = await registerAndLogin("mcp-open@test.local");
    const user0 = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    expect(user0[0].mcpPlan).toBe("none");

    await applyPaidTier(userId, "platinum", new Date(), "monthly", "advanced");
    const user = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    expect(user[0].membershipTier).toBe("platinum");
    expect(user[0].mcpPlan).toBe("advanced");
    expect(user[0].mcpExpiresAt).toBeTruthy();
  });

  // ─── mock-complete end-to-end: platinum premium order → paid + mcp opened ───
  it("mock-complete: platinum premium order → user mcpPlan=premium", async () => {
    const { token, userId } = await registerAndLogin("mcp-premium@test.local");
    const co = await app.inject({
      method: "POST",
      url: "/api/v1/payments/checkout",
      headers: { Authorization: `Bearer ${token}` },
      payload: { tier: "platinum", mcpPlan: "premium", cycle: "monthly" },
    });
    const coBody = JSON.parse(co.body);
    expect(coBody.amount).toBe(4500);

    const mc = await app.inject({
      method: "POST",
      url: "/api/v1/payments/mock-complete",
      headers: { Authorization: `Bearer ${token}` },
      payload: { merchantOrderNo: coBody.merchantOrderNo },
    });
    expect(mc.statusCode).toBe(200);

    const user = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    expect(user[0].membershipTier).toBe("platinum");
    expect(user[0].mcpPlan).toBe("premium");
  });

  // ─── JWT claim 帶 mcpPlan ───
  it("resolveAccessTokenPayload: platinum+mcp → token carries mcpPlan; non-platinum → none", () => {
    const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const p = resolveAccessTokenPayload({
      id: "u-mcp", email: "mcp@t.l", membershipTier: "platinum",
      membershipExpiresAt: future, mcpPlan: "advanced", mcpExpiresAt: future,
    });
    expect(p.tier).toBe("platinum");
    expect(p.mcpPlan).toBe("advanced");

    const pro = resolveAccessTokenPayload({
      id: "u-pro", email: "pro@t.l", membershipTier: "pro",
      membershipExpiresAt: future, mcpPlan: "advanced", mcpExpiresAt: future,
    });
    expect(pro.tier).toBe("pro");
    expect(pro.mcpPlan).toBe("none"); // mcp 僅 platinum 有效

    const expired = resolveAccessTokenPayload({
      id: "u-exp", email: "e@t.l", membershipTier: "platinum",
      membershipExpiresAt: new Date("2020-01-01"), mcpPlan: "advanced", mcpExpiresAt: new Date("2020-01-01"),
    });
    expect(expired.tier).toBe("free");
    expect(expired.mcpPlan).toBe("none");
  });

  // ─── schema enum + migration 後台 states ───
  it("schema: membership_tier enum 已含 platinum, users.mcpPlan 欄位存在", async () => {
    const { rows } = await db.execute("SELECT unnest(enum_range(NULL::membership_tier)) AS v");
    const values = rows.map((r: any) => r.v);
    expect(values).toContain("platinum");

    const cols = await db.execute(
      "SELECT column_name FROM information_schema.columns WHERE table_name='users' AND column_name IN ('mcp_plan','mcp_expires_at')"
    );
    expect(cols.rows.length).toBe(2);
  });
});
