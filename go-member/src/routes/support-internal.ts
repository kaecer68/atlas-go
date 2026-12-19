import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { users } from "../db/schema";
import { requireInternalKey } from "../middleware/internal-auth";
import { resolveAccessTokenPayload } from "../services/user.service";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * support-hub Phase 3：唯讀會員狀態查詢（僅限 atlas 等內部服務，X-Internal-Key）。
 * 只回客服需要的會員摘要；不回 email、password hash、token 或任何敏感欄位。
 */
export default async function supportInternalRoutes(
  fastify: FastifyInstance,
  _opts: FastifyPluginOptions
) {
  fastify.addHook("preHandler", requireInternalKey);

  fastify.get("/users/:userId/status", async (request, reply) => {
    const { userId } = request.params as { userId: string };
    if (!UUID_RE.test(userId)) {
      reply.status(404);
      return { ok: false, error: "not_found" };
    }
    const rows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    const user = rows[0];
    if (!user || user.deletedAt) {
      reply.status(404);
      return { ok: false, error: "not_found" };
    }
    const payload = resolveAccessTokenPayload(user);
    return {
      ok: true,
      data: {
        user_id: user.id,
        display_name: user.displayName,
        account_status: user.status,
        banned: user.banned,
        tier: payload.tier,
        mcp_plan: payload.mcpPlan,
        membership_expires_at: payload.membershipExpiresAt || null,
        created_at: user.createdAt,
      },
    };
  });
}
