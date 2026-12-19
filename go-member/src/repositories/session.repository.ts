import { eq, and, gt } from "drizzle-orm";
import { db } from "../db/index";
import { sessions, type Session, type NewSession } from "../db/schema";

export class SessionRepository {
  async findById(id: string): Promise<Session | undefined> {
    const result = await db.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    return result[0];
  }

  async findByRefreshTokenHash(hash: string): Promise<Session | undefined> {
    const result = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.refreshTokenHash, hash), gt(sessions.expiresAt, new Date())))
      .limit(1);
    return result[0];
  }

  async findByUserId(userId: string): Promise<Session[]> {
    return db
      .select()
      .from(sessions)
      .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())));
  }

  async create(data: NewSession): Promise<Session> {
    const result = await db.insert(sessions).values(data).returning();
    return result[0];
  }

  async delete(id: string): Promise<void> {
    await db.delete(sessions).where(eq(sessions.id, id));
  }

  async deleteByUserId(userId: string): Promise<void> {
    await db.delete(sessions).where(eq(sessions.userId, userId));
  }
}

export const sessionRepository = new SessionRepository();
