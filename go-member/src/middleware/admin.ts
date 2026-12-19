import type { FastifyReply, FastifyRequest } from "fastify";
import { db } from "../db/index";
import { users } from "../db/schema";
import { eq } from "drizzle-orm";


export async function requireAdmin(request: FastifyRequest, reply: FastifyReply) {
  const userId = (request as any).user?.userId;
  if (!userId) {
    reply.status(403);
    return reply.send({ error: { code: "FORBIDDEN", message: "需要管理員權限" } });
  }

  const user = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user[0] || user[0].role !== "admin") {
    reply.status(403);
    return reply.send({ error: { code: "FORBIDDEN", message: "需要管理員權限" } });
  }
}
