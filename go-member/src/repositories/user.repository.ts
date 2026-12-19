import { eq, and, isNull, gt } from "drizzle-orm";
import { db } from "../db/index";
import { users, type User, type NewUser } from "../db/schema";

export class UserRepository {
  async findById(id: string): Promise<User | undefined> {
    const result = await db.select().from(users).where(eq(users.id, id)).limit(1);
    return result[0];
  }

  async findByEmail(email: string): Promise<User | undefined> {
    const result = await db
      .select()
      .from(users)
      .where(and(eq(users.email, email), isNull(users.deletedAt)))
      .limit(1);
    return result[0];
  }

  async findByVerificationToken(token: string): Promise<User | undefined> {
    const result = await db
      .select()
      .from(users)
      .where(
        and(
          eq(users.verificationToken, token),
          gt(users.verificationTokenExpires, new Date()),
          isNull(users.deletedAt)
        )
      )
      .limit(1);
    return result[0];
  }

  async findByResetToken(token: string): Promise<User | undefined> {
    const result = await db
      .select()
      .from(users)
      .where(
        and(
          eq(users.resetToken, token),
          gt(users.resetTokenExpires, new Date()),
          isNull(users.deletedAt)
        )
      )
      .limit(1);
    return result[0];
  }

  async create(data: NewUser): Promise<User> {
    const result = await db.insert(users).values(data).returning();
    return result[0];
  }

  async update(id: string, data: Partial<NewUser>): Promise<User> {
    const result = await db
      .update(users)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(users.id, id))
      .returning();
    return result[0];
  }

  async delete(id: string): Promise<void> {
    await db.update(users).set({ deletedAt: new Date() }).where(eq(users.id, id));
  }

  async findByProvider(provider: string, providerId: string): Promise<User | undefined> {
    const result = await db
      .select()
      .from(users)
      .where(
        and(
          eq(users.provider, provider as any),
          eq(users.providerId, providerId),
          isNull(users.deletedAt)
        )
      )
      .limit(1);
    return result[0];
  }

  /**
   * 依平台外部 ID 反查用戶(hermes-authz 權限鏈用)。
   * 與 findByProvider 邏輯相同,語意為「platform 綁定查詢」:
   * provider = 平台名稱("line"/"telegram"/"slack"), providerId = 該平台 user id。
   */
  async findByPlatform(provider: string, providerId: string): Promise<User | undefined> {
    return this.findByProvider(provider, providerId);
  }

  async linkProvider(id: string, provider: string, providerId: string): Promise<User> {
    const result = await db
      .update(users)
      .set({
        provider: provider as any,
        providerId,
        emailVerified: true, // OAuth provider 已驗證 email
        updatedAt: new Date(),
      })
      .where(eq(users.id, id))
      .returning();
    return result[0];
  }
}

export const userRepository = new UserRepository();
