import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users } from "../../src/db/schema";
import { eq, inArray } from "drizzle-orm";
import { seedMembershipTiers } from "../../src/db/seed";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
const createdEmails: string[] = [];

async function createUser(email: string, tier: string, expiresAt?: Date) {
  const result = await db.insert(users).values({
    email,
    passwordHash: "x",
    name: "Token Test",
    status: "approved",
    emailVerified: true,
    membershipTier: tier as any,
    membershipExpiresAt: expiresAt || null,
    loginAttempts: 0,
  }).returning();
  createdEmails.push(email);
  return result[0];
}

describe("Access Token tier claim", () => {
  beforeAll(async () => {
    app = await buildApp();
    await seedMembershipTiers(); // test DB 需要 tiers 才有 plans
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  it("resolveAccessTokenPayload: free user → tier=free, no expiry", async () => {
    const { resolveAccessTokenPayload } = await import("../../src/services/user.service");
    const p = resolveAccessTokenPayload({
      id: "u1", email: "a@b.c", membershipTier: "free", membershipExpiresAt: null,
    });
    expect(p.tier).toBe("free");
    expect(p.membershipExpiresAt).toBe("");
  });

  it("resolveAccessTokenPayload: active pro → tier=pro with expiry", async () => {
    const { resolveAccessTokenPayload } = await import("../../src/services/user.service");
    const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const p = resolveAccessTokenPayload({
      id: "u2", email: "b@c.d", membershipTier: "pro", membershipExpiresAt: future,
    });
    expect(p.tier).toBe("pro");
    expect(p.membershipExpiresAt).toBe(future.toISOString());
  });

  it("resolveAccessTokenPayload: expired pro → tier downgraded to free", async () => {
    const { resolveAccessTokenPayload } = await import("../../src/services/user.service");
    const past = new Date("2020-01-01");
    const p = resolveAccessTokenPayload({
      id: "u3", email: "c@d.e", membershipTier: "pro", membershipExpiresAt: past,
    });
    expect(p.tier).toBe("free"); // 降級
    expect(p.membershipExpiresAt).toBe("");
  });

  it("dashboard API returns membership + plans + orders + token tier", async () => {
    const user = await createUser("dash-test@test.local", "basic", new Date(Date.now() + 30 * 24 * 60 * 60 * 1000));

    // 直接用 access token 呼叫 dashboard
    // 先透過 mock OAuth 拿 token(access token 帶 tier)
    // 用 mock-google callback(email 對應 user)
    const oauthRes = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oauth/mock-google/callback?email=dash-test@test.local&name=Dash`,
    });
    expect(oauthRes.statusCode).toBe(302);
    const location = oauthRes.headers.location as string;
    const token = location.split("token=")[1].split("&")[0];

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/membership/dashboard",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const data = JSON.parse(res.body);
    expect(data.membership.tier).toBe("basic");
    expect(data.membership.permissions).toContain("chat.group.ask");
    expect(data.membership.permissions).not.toContain("chat.vip.room");
    // plans 有定價
    const pro = data.plans.find((p: any) => p.tierId === "pro");
    expect(pro.price).toBe(600);
    const platinum = data.plans.find((p: any) => p.tierId === "platinum");
    expect(platinum?.price).toBe(1200);
    // token tier claim
    expect(data.token.tier).toBe("basic");
  });

  it("dashboard API: 401 without token", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/membership/dashboard",
    });
    expect(res.statusCode).toBe(401);
  });
});
