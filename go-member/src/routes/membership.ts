import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { userService } from "../services/user.service";
import { db } from "../db/index";
import { orders, membershipTiers, users } from "../db/schema";
import { eq, desc } from "drizzle-orm";
import { authenticate } from "../middleware/authenticate";
import { resolveAccessTokenPayload } from "../services/user.service";

// tier → 權限清單(與 gRPC handlers 對齊, dashboard 顯示用)
export // SSOT-ANCHOR tier_permissions:free=1,basic=3,pro=4,platinum=5
// ⚠️  歷史副本 — SSOT 在 hermes-authz/hermes_authz/permissions.py
// fixtures/tier-permissions.json 是中間檔(從 hermes-authz export 而來)
// CI 護欄:.github/workflows/ssot-check.yml 確保 5 個 platinum permissions 跟 fixtures 一致
// 未來退役方向:改用 tierPermissionsService.getPermissionsForTier(tier) 取代 hardcode
const TIER_PERMISSIONS: Record<string, string[]> = {
  free: ["chat.group.read"],
  basic: ["chat.group.read", "chat.group.ask", "tool.atlas.query"],
  pro: ["chat.group.read", "chat.group.ask", "chat.vip.room", "tool.atlas.query"],
  platinum: [
    "chat.group.read", "chat.group.ask", "chat.vip.room", "tool.atlas.query", "mcp.access",
  ],
};

export default async function membershipRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  fastify.addHook("preHandler", authenticate);

  fastify.get("/", async (request) => {
    const userId = (request as any).user.userId;
    return userService.getMembership(userId);
  });

  // ─── GET /api/v1/membership/dashboard — 用戶會員 dashboard ───
  fastify.get("/dashboard", async (request) => {
    const userId = (request as any).user.userId;
    const user = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user[0]) throw new Error("user not found");

    const now = new Date();
    const tier = (user[0].membershipTier || "free") as string;
    const expired = user[0].membershipExpiresAt
      ? user[0].membershipExpiresAt.getTime() <= now.getTime()
      : false;
    const effectiveTier = expired ? "free" : tier;

    // 訂單歷史
    const orderList = await db
      .select()
      .from(orders)
      .where(eq(orders.userId, userId))
      .orderBy(desc(orders.createdAt))
      .limit(20);

    // 方案清單(定價)
    const tiers = await db.select().from(membershipTiers).orderBy(membershipTiers.sortOrder);

    // 重新簽發的 token payload(dashboard 顯示目前資格)
    const tokenPayload = resolveAccessTokenPayload(user[0]);

    return {
      user: {
        id: user[0].id,
        email: user[0].email,
        name: user[0].name,
        displayName: user[0].displayName,
      },
      membership: {
        tier: effectiveTier,
        status: expired ? "expired" : "active",
        expiresAt: user[0].membershipExpiresAt,
        mcpPlan: user[0].mcpPlan || "none",
        mcpExpiresAt: user[0].mcpExpiresAt,
        permissions: TIER_PERMISSIONS[effectiveTier] || TIER_PERMISSIONS.free,
      },
      plans: tiers.map((t) => ({
        tierId: t.tierId,
        name: t.name,
        price: t.price,
        description: t.description,
      })),
      orders: orderList.map((o) => ({
        id: o.id,
        merchantOrderNo: o.merchantOrderNo,
        tier: o.tier,
        amount: o.amount,
        status: o.status,
        createdAt: o.createdAt,
      })),
      token: {
        tier: tokenPayload.tier,
        mcpPlan: tokenPayload.mcpPlan || "none",
        membershipExpiresAt: tokenPayload.membershipExpiresAt,
      },
    };
  });
}
