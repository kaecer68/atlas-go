import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { db } from "../../src/db/index";
import { users, expiryReminders } from "../../src/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { runExpiryReminder, REMINDER_MILESTONE_DAYS } from "../../src/services/expiry-reminder.service";

// 記錄 reminder email 呼叫(測試環境無 SMTP,用 mock 取代寄信)
const { reminderCalls } = vi.hoisted(() => ({
  reminderCalls: [] as { to: string; name: string | null; tier: string; expiresAt: Date }[],
}));

vi.mock("../../src/services/email.service", () => ({
  sendMembershipExpiryReminder: vi.fn(
    async (to: string, name: string | null, tier: string, expiresAt: Date) => {
      reminderCalls.push({ to, name, tier, expiresAt });
    }
  ),
}));

const createdEmails: string[] = [];

async function createUser(email: string, tier: string, expiresAt?: Date, deletedAt?: Date) {
  const result = await db.insert(users).values({
    email,
    passwordHash: "x",
    name: "Expiry Reminder Test",
    status: "approved",
    emailVerified: true,
    membershipTier: tier as any,
    membershipExpiresAt: expiresAt || null,
    loginAttempts: 0,
    deletedAt: deletedAt || null,
  }).returning();
  createdEmails.push(email);
  return result[0];
}

// 固定 now:讓「剩餘天數」可確定計算(避免真實時間跨過節點邊界的 flake)
const FIXED_NOW = new Date("2026-09-01T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

describe("Membership Expiry Reminder (節點制 14/7/3/1 天)", () => {
  beforeEach(() => {
    reminderCalls.length = 0;
  });

  afterAll(async () => {
    if (createdEmails.length > 0) {
      // expiry_reminders FK onDelete cascade:刪 user 會一併清 reminder 記錄
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  it("每個提醒節點(14/7/3/1 天)各寄一封", async () => {
    expect(REMINDER_MILESTONE_DAYS).toEqual([14, 7, 3, 1]);
    const emails: string[] = [];
    for (const days of REMINDER_MILESTONE_DAYS) {
      const email = `rem-node-${days}@test.local`;
      emails.push(email);
      await createUser(email, "basic", new Date(FIXED_NOW.getTime() + days * DAY_MS));
    }

    const result = await runExpiryReminder(FIXED_NOW);

    expect(result.scanned).toBeGreaterThanOrEqual(4);
    for (const email of emails) {
      expect(reminderCalls.some((c) => c.to === email)).toBe(true);
    }
    // 14 天節點的信:剩餘天數與到期日正確
    const call = reminderCalls.find((c) => c.to === emails[0]);
    expect(call?.name).toBe("Expiry Reminder Test");
    expect(call?.tier).toBe("basic");
    expect(call?.expiresAt.getTime()).toBe(FIXED_NOW.getTime() + 14 * DAY_MS);
  });

  it("非節點天數(如 10 天)不寄信", async () => {
    await createUser("rem-10d@test.local", "pro", new Date(FIXED_NOW.getTime() + 10 * DAY_MS));
    await runExpiryReminder(FIXED_NOW);
    expect(reminderCalls.some((c) => c.to === "rem-10d@test.local")).toBe(false);
  });

  it("已過期會員不寄信", async () => {
    await createUser("rem-past@test.local", "basic", new Date("2020-01-01"));
    await runExpiryReminder(FIXED_NOW);
    expect(reminderCalls.some((c) => c.to === "rem-past@test.local")).toBe(false);
  });

  it("free 會員不寄信", async () => {
    await createUser("rem-free@test.local", "free", new Date(FIXED_NOW.getTime() + 7 * DAY_MS));
    await runExpiryReminder(FIXED_NOW);
    expect(reminderCalls.some((c) => c.to === "rem-free@test.local")).toBe(false);
  });

  it("已刪除會員不寄信", async () => {
    await createUser("rem-deleted@test.local", "basic", new Date(FIXED_NOW.getTime() + 7 * DAY_MS), new Date());
    await runExpiryReminder(FIXED_NOW);
    expect(reminderCalls.some((c) => c.to === "rem-deleted@test.local")).toBe(false);
  });

  it("去重:同節點第二次掃描不再寄(expiry_reminders 有記錄)", async () => {
    const email = "rem-dedupe@test.local";
    const userId = (await createUser(email, "basic", new Date(FIXED_NOW.getTime() + 14 * DAY_MS))).id;

    const first = await runExpiryReminder(FIXED_NOW);
    expect(first.reminded).toBeGreaterThanOrEqual(1);
    expect(reminderCalls.filter((c) => c.to === email).length).toBe(1);

    // 第二次(同一天再掃) → 同節點不重複寄
    const second = await runExpiryReminder(FIXED_NOW);
    expect(reminderCalls.filter((c) => c.to === email).length).toBe(1);

    // 記錄存在
    const rows = await db.select().from(expiryReminders)
      .where(and(eq(expiryReminders.userId, userId), eq(expiryReminders.milestoneDays, 14)));
    expect(rows.length).toBe(1);
    expect(second.reminded).toBe(0);
  });

  it("不同節點可各自寄一封(14 天寄過,7 天仍會寄)", async () => {
    const email = "rem-two-nodes@test.local";
    await createUser(email, "basic", new Date(FIXED_NOW.getTime() + 14 * DAY_MS));

    // 第 0 天:剩 14 天 → 寄 14 天節點
    await runExpiryReminder(FIXED_NOW);
    expect(reminderCalls.filter((c) => c.to === email).length).toBe(1);

    // 第 7 天後:剩 7 天 → 寄 7 天節點(不同 milestoneDays,不去重)
    const later = new Date(FIXED_NOW.getTime() + 7 * DAY_MS);
    await runExpiryReminder(later);
    expect(reminderCalls.filter((c) => c.to === email).length).toBe(2);
  });

  it("returns reminded count matching sent emails", async () => {
    const result = await runExpiryReminder(FIXED_NOW);
    expect(result.reminded).toBe(reminderCalls.length);
  });
});
