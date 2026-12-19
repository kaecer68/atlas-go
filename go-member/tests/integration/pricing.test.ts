import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { db } from "../../src/db/index";
import { membershipTiers } from "../../src/db/schema";
import { eq, inArray } from "drizzle-orm";
import { seedMembershipTiers, DEFAULT_MEMBERSHIP_TIERS } from "../../src/db/seed";

describe("Membership Pricing Seed", () => {
  afterAll(async () => {
    // 清理測試建立的 tiers(保留原有 data 不受影響)
    const tierIds = DEFAULT_MEMBERSHIP_TIERS.map((t) => t.tierId);
    // 只刪 test 環境的(free/basic/pro 是 seed 建的)
    await db.delete(membershipTiers).where(inArray(membershipTiers.tierId, tierIds));
  });

  it("pricing constants: free=0 / basic=300 / pro=600 / platinum=1200", () => {
    const prices = Object.fromEntries(DEFAULT_MEMBERSHIP_TIERS.map((t) => [t.tierId, t.price]));
    expect(prices).toEqual({ free: 0, basic: 300, pro: 600, platinum: 1200 });
    // 尊榮(platinum)已定案:1200
    const platinum = DEFAULT_MEMBERSHIP_TIERS.find((t) => t.tierId === "platinum");
    expect(platinum?.name).toBe("尊榮會員");
    expect(platinum?.price).toBe(1200);
  });

  it("seedMembershipTiers creates free/basic/pro with correct price", async () => {
    await seedMembershipTiers();

    for (const tier of DEFAULT_MEMBERSHIP_TIERS) {
      const row = await db
        .select()
        .from(membershipTiers)
        .where(eq(membershipTiers.tierId, tier.tierId))
        .limit(1);
      expect(row[0]).toBeDefined();
      expect(row[0].price).toBe(tier.price);
      expect(row[0].name).toBe(tier.name);
    }
  });

  it("seedMembershipTiers is idempotent (re-run doesn't duplicate)", async () => {
    await seedMembershipTiers();
    await seedMembershipTiers();

    for (const tier of DEFAULT_MEMBERSHIP_TIERS) {
      const rows = await db
        .select()
        .from(membershipTiers)
        .where(eq(membershipTiers.tierId, tier.tierId));
      expect(rows.length).toBe(1); // 不重複
    }
  });

  it("price column exists in schema (1200 tier reserved, not created)", async () => {
    // 驗證 price 欄位存在(migration 0010)
    const cols = await db.execute(
      "SELECT column_name FROM information_schema.columns WHERE table_name='membership_tiers' AND column_name='price'"
    );
    expect(cols.rows.length).toBe(1);
  });
});
