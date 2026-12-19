import { db } from "../db/index";
import { users, expiryReminders } from "../db/schema";
import { and, gt, lte, ne, isNull, eq } from "drizzle-orm";
import { sendMembershipExpiryReminder } from "./email.service";

// ─────────────────────────────────────────────────────────────
// 會員到期前提醒排程(節點制)
// 每日掃描未過期付費會員(tier != free / 未刪除 / membershipExpiresAt 非空且未過期),
// 計算剩餘整數天數,當天數 = 14 / 7 / 3 / 1 時各寄一封提醒(含續費連結)。
// 去重:expiry_reminders 表 unique(userId, milestoneDays) — 寄出前查重、
// 寄出後記錄,同一節點只會寄一次(每日多次掃描不會重複寄)。
// ─────────────────────────────────────────────────────────────

export interface ExpiryReminderResult {
  scanned: number;
  reminded: number;
}

// 提醒節點:到期前 14 / 7 / 3 / 1 天各寄一封
export const REMINDER_MILESTONE_DAYS = [14, 7, 3, 1];
const DAY_MS = 24 * 60 * 60 * 1000;

/** 兩個日期相差的整數「日曆天」數(以 UTC 日期為準,不受 DST 小時差影響) */
function daysBetween(from: Date, to: Date): number {
  const a = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  const b = Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate());
  return Math.round((b - a) / DAY_MS);
}

export async function runExpiryReminder(now: Date = new Date()): Promise<ExpiryReminderResult> {
  // 最遠節點 14 天前;再多掃描一天當餘數緩衝(避免 14.x 天落在掃描範圍外)
  const scanEnd = new Date(now.getTime() + (Math.max(...REMINDER_MILESTONE_DAYS) + 1) * DAY_MS);

  // 掃描「未過期」的付費會員(gt 保證 membershipExpiresAt 非 null 且 > now)
  const dueUsers = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      membershipTier: users.membershipTier,
      membershipExpiresAt: users.membershipExpiresAt,
    })
    .from(users)
    .where(
      and(
        gt(users.membershipExpiresAt, now),
        lte(users.membershipExpiresAt, scanEnd),
        ne(users.membershipTier, "free"),
        isNull(users.deletedAt)
      )
    );

  let reminded = 0;
  for (const user of dueUsers) {
    // where 條件保證 membershipExpiresAt 非 null
    const expiresAt = user.membershipExpiresAt!;
    const remainingDays = daysBetween(now, expiresAt);
    if (!REMINDER_MILESTONE_DAYS.includes(remainingDays)) continue;

    try {
      // 去重 1:寄出前查重 — 同 (userId, milestoneDays) 已寄過則跳過
      const existing = await db
        .select({ id: expiryReminders.id })
        .from(expiryReminders)
        .where(
          and(
            eq(expiryReminders.userId, user.id),
            eq(expiryReminders.milestoneDays, remainingDays)
          )
        )
        .limit(1);
      if (existing[0]) continue;

      await sendMembershipExpiryReminder(user.email, user.name, user.membershipTier, expiresAt);

      // 去重 2:寄出後記錄(unique(userId, milestoneDays) 防並發重複寄)
      await db
        .insert(expiryReminders)
        .values({ userId: user.id, milestoneDays: remainingDays, sentAt: now })
        .onConflictDoNothing();
      reminded++;
      console.log(`[expiry-cron] expiry reminder sent to ${user.email} (${user.membershipTier}, D-${remainingDays}, expires ${expiresAt.toISOString()})`);
    } catch (err) {
      console.error(`[expiry-cron] failed to send expiry reminder to ${user.email}:`, err);
    }
  }

  return { scanned: dueUsers.length, reminded };
}
