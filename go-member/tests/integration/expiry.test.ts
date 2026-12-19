import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "../../src/db/index";
import { users } from "../../src/db/schema";
import { eq, inArray } from "drizzle-orm";
import { runExpiryDowngrade } from "../../src/services/expiry.service";

const createdEmails: string[] = [];

async function createUser(email: string, tier: string, expiresAt?: Date) {
  const result = await db.insert(users).values({
    email,
    passwordHash: "x",
    name: "Expiry Test",
    status: "approved",
    emailVerified: true,
    membershipTier: tier as any,
    membershipExpiresAt: expiresAt || null,
    loginAttempts: 0,
  }).returning();
  createdEmails.push(email);
  return result[0];
}

describe("Membership Expiry Downgrade", () => {
  afterAll(async () => {
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  it("downgrades expired paid members to free", async () => {
    await createUser("exp-basic@test.local", "basic", new Date("2020-01-01"));
    await createUser("exp-pro@test.local", "pro", new Date("2020-01-01"));

    const result = await runExpiryDowngrade();

    expect(result.downgraded).toBeGreaterThanOrEqual(2);

    const basic = await db.select().from(users).where(eq(users.email, "exp-basic@test.local")).limit(1);
    expect(basic[0].membershipTier).toBe("free");
    expect(basic[0].membershipExpiresAt).toBeNull();

    const pro = await db.select().from(users).where(eq(users.email, "exp-pro@test.local")).limit(1);
    expect(pro[0].membershipTier).toBe("free");
  });

  it("does not downgrade non-expired paid members", async () => {
    const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await createUser("exp-future@test.local", "basic", future);

    await runExpiryDowngrade();

    const user = await db.select().from(users).where(eq(users.email, "exp-future@test.local")).limit(1);
    expect(user[0].membershipTier).toBe("basic"); // 未過期,保持
    expect(user[0].membershipExpiresAt).not.toBeNull();
  });

  it("does not touch free members (no expiry)", async () => {
    await createUser("exp-free@test.local", "free", null);

    await runExpiryDowngrade();

    const user = await db.select().from(users).where(eq(users.email, "exp-free@test.local")).limit(1);
    expect(user[0].membershipTier).toBe("free");
  });

  it("returns downgrade summary (scanned/downgraded)", async () => {
    await createUser("exp-summary@test.local", "pro", new Date("2021-01-01"));
    const result = await runExpiryDowngrade();
    expect(result.scanned).toBeGreaterThanOrEqual(1);
    expect(result.downgradedUsers.length).toBe(result.downgraded);
  });
});
