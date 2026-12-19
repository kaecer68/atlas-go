import { and, eq } from "drizzle-orm";
import { db } from "../db";
import { userPlatforms, users, type User } from "../db/schema";

/**
 * Phase 0 — 多平台綁定 repository
 *
 * 職責:管理 user_platforms CRUD,以及依 (platform, platform_user_id) 反查 user。
 *       hermes-authz 的 GetMembershipByPlatform 透過這層解析平台帳號 → go-member user。
 *
 * 注意:users 表的 provider / providerId 是「登入主平台」(向下相容)。
 *       本 repo 只管「登入以外的平台識別」(用 user_platforms)。
 */
export type Platform = "line" | "telegram" | "discord";

export class UserPlatformRepository {
  /**
   * 查 user 已存在的綁定(內部輔助)。
   */
  private async findExisting(
    userId: string,
    platform: Platform,
    platformUserId: string
  ): Promise<typeof userPlatforms.$inferSelect | undefined> {
    const rows = await db
      .select()
      .from(userPlatforms)
      .where(
        and(
          eq(userPlatforms.userId, userId),
          eq(userPlatforms.platform, platform),
          eq(userPlatforms.platformUserId, platformUserId)
        )
      )
      .limit(1);
    return rows[0];
  }

  /**
   * 綁定 user ↔ platform_user_id。
   * 重複綁定(同一 user)回傳既有 row;若被其他 user 佔用則 throw。
   */
  async linkPlatform(
    userId: string,
    platform: Platform,
    platformUserId: string,
    displayName?: string
  ): Promise<typeof userPlatforms.$inferSelect> {
    // 1. 跨 user 唯一性檢查:該 platform + platform_user_id 是否已被其他人綁
    const owner = await this.findUserByPlatform(platform, platformUserId);
    if (owner && owner.id !== userId) {
      throw new Error(`此 ${platform} 帳號已被其他會員綁定`);
    }
    // 2. 同一 user 已綁過 → 更新 displayName(若有)
    const existing = await this.findExisting(userId, platform, platformUserId);
    if (existing) {
      if (displayName && displayName !== existing.displayName) {
        const upd = await db
          .update(userPlatforms)
          .set({ displayName })
          .where(eq(userPlatforms.id, existing.id))
          .returning();
        return upd[0];
      }
      return existing;
    }
    // 3. 新綁
    const inserted = await db
      .insert(userPlatforms)
      .values({ userId, platform, platformUserId, displayName: displayName || null })
      .returning();
    return inserted[0];
  }

  /**
   * 解除綁定(只能解綁自己的)。
   */
  async unlinkPlatform(
    userId: string,
    platform: Platform,
    platformUserId: string
  ): Promise<boolean> {
    const result = await db
      .delete(userPlatforms)
      .where(
        and(
          eq(userPlatforms.userId, userId),
          eq(userPlatforms.platform, platform),
          eq(userPlatforms.platformUserId, platformUserId)
        )
      )
      .returning();
    return result.length > 0;
  }

  /**
   * 列出 user 已綁定的所有平台。
   */
  async listForUser(userId: string): Promise<Array<typeof userPlatforms.$inferSelect>> {
    return db.select().from(userPlatforms).where(eq(userPlatforms.userId, userId));
  }

  /**
   * 依 (platform, platform_user_id) 反查 user(hermes-authz GetMembershipByPlatform 用)。
   * Phase 0: 先查 user_platforms(社群綁定);fallback users(provider, providerId)(主登入平台,向後相容)。
   */
  async findUserByPlatform(platform: string, platformUserId: string): Promise<User | undefined> {
    // 1. user_platforms(社群綁定)優先
    const platformRows = await db
      .select()
      .from(userPlatforms)
      .where(
        and(
          eq(userPlatforms.platform, platform as any),
          eq(userPlatforms.platformUserId, platformUserId)
        )
      )
      .limit(1);
    if (platformRows[0]) {
      const userRows = await db
        .select()
        .from(users)
        .where(eq(users.id, platformRows[0].userId))
        .limit(1);
      const u = userRows[0];
      if (u && !u.deletedAt) return u;
    }
    // 2. Fallback:users(provider, providerId) — 主登入平台向後相容(已 OAuth 註冊的 LINE/Google user)
    const userRows = await db
      .select()
      .from(users)
      .where(
        and(
          eq(users.provider, platform as any),
          eq(users.providerId, platformUserId)
        )
      )
      .limit(1);
    const u = userRows[0];
    if (u && !u.deletedAt) return u;
    return undefined;
  }
}

export const userPlatformRepository = new UserPlatformRepository();
