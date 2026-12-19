import { db } from "../db/index";
import { users } from "../db/schema";
import { lt, and, ne, isNull, eq } from "drizzle-orm";
import { triggerVipRoomTierExpired } from "./vip-room.service";

// ─────────────────────────────────────────────────────────────
// 會員到期降級排程
// 每日掃描 membershipExpiresAt < now 且 tier != free 的用戶
//   → 降為 free + 記錄(可擴充 downgrade_logs 表)
// ─────────────────────────────────────────────────────────────

export interface DowngradeResult {
  scanned: number;
  downgraded: number;
  downgradedUsers: { id: string; email: string; fromTier: string }[];
}

export async function runExpiryDowngrade(now: Date = new Date()): Promise<DowngradeResult> {
  // 掃描已過期的付費會員
  const expiredUsers = await db
    .select({ id: users.id, email: users.email, membershipTier: users.membershipTier })
    .from(users)
    .where(
      and(
        lt(users.membershipExpiresAt, now),
        ne(users.membershipTier, "free"),
        isNull(users.deletedAt)
      )
    );

  const downgraded: DowngradeResult["downgradedUsers"] = [];

  for (const user of expiredUsers) {
    await db
      .update(users)
      .set({
        membershipTier: "free",
        membershipExpiresAt: null,
        updatedAt: now,
      })
      .where(eq(users.id, user.id));
    downgraded.push({ id: user.id, email: user.email, fromTier: user.membershipTier });
    console.log(`[expiry-cron] downgraded ${user.email} from ${user.membershipTier} to free`);
    // ── VIP room: 到期/降級 → 標記 expired(保留 30 天)+ 通知(fire-and-forget) ──
    void triggerVipRoomTierExpired(user.id);
  }

  // 7 天白銀體驗期到期:清掉過期的 trial(讓 tier 計算回到 free)
  const expiredTrials = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(
      and(
        lt(users.trialEndsAt, now),
        isNull(users.deletedAt)
      )
    );

  for (const user of expiredTrials) {
    await db
      .update(users)
      .set({ trialEndsAt: null, updatedAt: now })
      .where(eq(users.id, user.id));
    console.log(`[expiry-cron] trial expired: ${user.email} (回歸 free)`);
  }

  return { scanned: expiredUsers.length, downgraded: downgraded.length, downgradedUsers: downgraded };
}
