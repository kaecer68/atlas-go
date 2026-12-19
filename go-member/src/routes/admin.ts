import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { db } from "../db/index";
import { users, oauthClients, sessions, orders, userPlatforms, vipRooms, vipRoomPool, adminAuditLogs } from "../db/schema";
import { auditService, auditActor } from "../services/audit.service";
import { userPlatformRepository, type Platform } from "../repositories/user-platform.repository";
import { bindTokenService } from "../services/bind-token.service";
import { eq, like, desc, count, and, isNull, gt, sql, inArray } from "drizzle-orm";
import { authenticate } from "../middleware/authenticate";
import { requireAdmin } from "../middleware/admin";
import { Errors, zodValidationError } from "../utils/errors";
import { applicationService } from "../services/application.service";
import { applyPaidTier, CYCLE_DAYS } from "../services/payment.service";
import { settingsService } from "../services/settings.service";
import { sendBindInviteEmail } from "../services/email.service";
import {
  isVipTier,
  ensureVipRoomAndNotify,
  getVipRoomByUserId,
  notifyVipRoomReady,
  registerVipRoomChannel,
  releaseVipRoomForUser,
  suspendVipRoomForUser,
  triggerVipRoomProvisioning,
  triggerVipRoomTierExpired,
  listPoolGroups,
  getPoolStats,
  addPoolGroup,
  disablePoolGroup,
  reEnablePoolGroup,
  autoProvisionPool,
} from "../services/vip-room.service";

const listUsersQuerySchema = z.object({
  page: z.string().optional().default("1"),
  limit: z.string().optional().default("20"),
  search: z.string().optional(),
  role: z.enum(["user", "admin"]).optional(),
  membershipTier: z.enum(["free", "basic", "pro", "platinum"]).optional(),
});

const banUserSchema = z.object({
  reason: z.string().min(1, "請填寫封鎖原因").max(2000),
});

const updateUserSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  name: z.string().min(1).max(100).optional(),
  nickname: z.string().min(1).max(100).optional(),
  phone: z.string().max(20).optional(),
  phoneVerified: z.boolean().optional(),
  membershipTier: z.enum(["free", "basic", "pro", "platinum"]).optional(),
  membershipExpiresAt: z.string().datetime().optional().nullable(),
  // MCP 接入分級(僅 platinum 上有效): none/basic/advanced/premium
  mcpPlan: z.enum(["none", "basic", "advanced", "premium"]).optional(),
  mcpExpiresAt: z.string().datetime().optional().nullable(),
  role: z.enum(["user", "admin"]).optional(),
  lockedUntil: z.string().datetime().optional().nullable(),
  birthDate: z.string().datetime().optional().nullable(),
  birthTime: z.string().max(10).optional(),
  dst: z.boolean().optional(),
  gender: z.string().max(20).optional(),
  religion: z.string().max(50).optional(),
  locale: z.string().max(10).optional(),
  timezone: z.string().max(50).optional(),
  devices: z.array(z.string()).optional(),
});

export default async function adminRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  fastify.addHook("preHandler", authenticate);
  fastify.addHook("preHandler", requireAdmin);

  fastify.get("/stats", async () => {
    const totalUsersResult = await db.select({ count: count() }).from(users).where(isNull(users.deletedAt));
    const totalUsers = totalUsersResult[0]?.count || 0;

    const verifiedUsersResult = await db
      .select({ count: count() })
      .from(users)
      .where(and(eq(users.emailVerified, true), isNull(users.deletedAt)));
    const verifiedUsers = verifiedUsersResult[0]?.count || 0;

    const adminUsersResult = await db
      .select({ count: count() })
      .from(users)
      .where(and(eq(users.role, "admin"), isNull(users.deletedAt)));
    const adminUsers = adminUsersResult[0]?.count || 0;

    const activeSessionsResult = await db.select({ count: count() }).from(sessions).where(gt(sessions.expiresAt, new Date()));
    const activeSessions = activeSessionsResult[0]?.count || 0;

    const oauthClientsResult = await db.select({ count: count() }).from(oauthClients);
    const totalOAuthClients = oauthClientsResult[0]?.count || 0;

    const proUsersResult = await db
      .select({ count: count() })
      .from(users)
      .where(and(eq(users.membershipTier, "pro"), isNull(users.deletedAt)));
    const proUsers = proUsersResult[0]?.count || 0;

    return {
      totalUsers,
      verifiedUsers,
      adminUsers,
      activeSessions,
      totalOAuthClients,
      proUsers,
      verificationRate: totalUsers > 0 ? Math.round((verifiedUsers / totalUsers) * 100) : 0,
    };
  });

  fastify.get("/users", async (request) => {
    const query = listUsersQuerySchema.parse(request.query);
    const page = parseInt(query.page);
    const limit = parseInt(query.limit);
    const offset = (page - 1) * limit;

    const conditions = [isNull(users.deletedAt)];

    if (query.search) {
      conditions.push(like(users.email, `%${query.search}%`));
    }

    if (query.role) {
      conditions.push(eq(users.role, query.role));
    }

    if (query.membershipTier) {
      conditions.push(eq(users.membershipTier, query.membershipTier));
    }

    const totalResult = await db
      .select({ count: count() })
      .from(users)
      .where(and(...conditions));
    const total = totalResult[0]?.count || 0;

    const userList = await db
      .select({
        id: users.id,
        email: users.email,
        displayName: users.displayName,
        name: users.name,
        nickname: users.nickname,
        phone: users.phone,
        phoneVerified: users.phoneVerified,
        emailVerified: users.emailVerified,
        role: users.role,
        membershipTier: users.membershipTier,
        membershipExpiresAt: users.membershipExpiresAt,
        locale: users.locale,
        timezone: users.timezone,
        birthDate: users.birthDate,
        birthTime: users.birthTime,
        dst: users.dst,
        religion: users.religion,
        googleConnected: users.googleConnected,
        lineConnected: users.lineConnected,
        devices: users.devices,
        personaWeights: users.personaWeights,
        tonePreferences: users.tonePreferences,
        blockedStyles: users.blockedStyles,
        lockedUntil: users.lockedUntil,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(and(...conditions))
      .orderBy(desc(users.createdAt))
      .limit(limit)
      .offset(offset);

    return {
      users: userList,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  });

  fastify.get("/users/:id", async (request) => {
    const { id } = request.params as { id: string };

    const user = await db
      .select()
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)))
      .limit(1);

    if (!user[0]) {
      throw Errors.userNotFound();
    }

    const userSessions = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.userId, id), gt(sessions.expiresAt, new Date())))
      .orderBy(desc(sessions.createdAt));

    // 安全:白名單 select,passwordHash/verificationToken/resetToken 等敏感欄位永不回傳(審計 PR-4)
    const {
      passwordHash: _ph,
      verificationToken: _vt,
      resetToken: _rt,
      loginAttempts: _la,
      bannedBy: _bb,
      bannedAt: _ba,
      ...safeUser
    } = user[0];
    return {
      ...safeUser,
      personaWeights: user[0].personaWeights ? JSON.parse(user[0].personaWeights) : null,
      tonePreferences: user[0].tonePreferences ? JSON.parse(user[0].tonePreferences) : null,
      sessions: userSessions,
    };
  });

  fastify.patch("/users/:id", async (request) => {
    const { id } = request.params as { id: string };

    const user = await db
      .select()
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)))
      .limit(1);

    if (!user[0]) {
      throw Errors.userNotFound();
    }
    const previousTier = user[0].membershipTier;

    const result = updateUserSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const updateData: Partial<typeof users.$inferInsert> = {
      updatedAt: new Date(),
    };

    const fields = [
      'displayName', 'name', 'nickname', 'phone', 'phoneVerified',
      'role', 'membershipTier', 'mcpPlan', 'locale', 'timezone',
      'birthTime', 'dst', 'gender', 'religion', 'devices'
    ] as const;

    fields.forEach(field => {
      if (result.data[field] !== undefined) {
        (updateData as any)[field] = result.data[field];
      }
    });

    if (result.data.membershipExpiresAt !== undefined) {
      updateData.membershipExpiresAt = result.data.membershipExpiresAt ? new Date(result.data.membershipExpiresAt) : null;
    }

    if (result.data.mcpExpiresAt !== undefined) {
      updateData.mcpExpiresAt = result.data.mcpExpiresAt ? new Date(result.data.mcpExpiresAt) : null;
    }

    if (result.data.lockedUntil !== undefined) {
      updateData.lockedUntil = result.data.lockedUntil ? new Date(result.data.lockedUntil) : null;
    }

    if (result.data.birthDate !== undefined) {
      updateData.birthDate = result.data.birthDate ? new Date(result.data.birthDate) : null;
    }

    const updated = await db.update(users).set(updateData).where(eq(users.id, id)).returning();

    // 審計 P2-12:審計日誌(role/tier 等管理面變更)
    await auditService.log({
      ...auditActor(request),
      action: "user.update",
      targetType: "user",
      targetId: id,
      beforeData: {
        role: user[0].role,
        membershipTier: user[0].membershipTier,
        membershipExpiresAt: user[0].membershipExpiresAt,
      },
      afterData: {
        role: updated[0].role,
        membershipTier: updated[0].membershipTier,
        membershipExpiresAt: updated[0].membershipExpiresAt,
      },
    });

    // ── VIP room 觸發(admin 直接改 tier/expiresAt)─────────────────────
    // 升 pro/platinum → 建立頻道 + 通知;降級/到期 → 標記 expired + 通知
    // (fire-and-forget;缺 token/綁定會記 pending 可重試,不阻斷 admin 操作)
    const newTier = updateData.membershipTier as string | undefined;
    if (newTier && newTier !== previousTier) {
      if (isVipTier(newTier)) {
        void triggerVipRoomProvisioning(id);
      } else if (isVipTier(previousTier)) {
        void triggerVipRoomTierExpired(id);
      }
    }

    return updated[0];
  });

  fastify.delete("/users/:id", async (request) => {
    const { id } = request.params as { id: string };

    const user = await db
      .select()
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)))
      .limit(1);

    if (!user[0]) {
      throw Errors.userNotFound();
    }

    await db.update(users).set({ deletedAt: new Date() }).where(eq(users.id, id));

    await db.delete(sessions).where(eq(sessions.userId, id));

    return { message: "用戶已刪除" };
  });

  fastify.get("/oauth-clients", async () => {
    const clients = await db.select().from(oauthClients).orderBy(desc(oauthClients.createdAt));
    return { clients };
  });

  // ─── 黑名單管理 ───
  fastify.post("/users/:id/ban", async (request) => {
    const { id } = request.params as { id: string };

    const user = await db
      .select()
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)))
      .limit(1);

    if (!user[0]) {
      throw Errors.userNotFound();
    }

    const result = banUserSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const adminId = (request as { user?: { userId?: string } }).user?.userId;
    if (!adminId) {
      throw Errors.forbidden();
    }

    // 同步終止該 user 的所有 session
    await db.delete(sessions).where(eq(sessions.userId, id));

    await db
      .update(users)
      .set({
        banned: true,
        bannedAt: new Date(),
        bannedBy: adminId,
        bannedReason: result.data.reason,
        updatedAt: new Date(),
      })
      .where(eq(users.id, id));

    // 審計 P2-12:審計日誌
    await auditService.log({
      ...auditActor(request),
      action: "user.ban",
      targetType: "user",
      targetId: id,
      afterData: { banned: true, bannedReason: result.data.reason },
    });

    return { message: "用戶已加入黑名單", id, banned: true };
  });

  fastify.post("/users/:id/unban", async (request) => {
    const { id } = request.params as { id: string };

    const user = await db
      .select()
      .from(users)
      .where(and(eq(users.id, id), isNull(users.deletedAt)))
      .limit(1);

    if (!user[0]) {
      throw Errors.userNotFound();
    }

    const adminId = (request as { user?: { userId?: string } }).user?.userId;
    if (!adminId) {
      throw Errors.forbidden();
    }

    await db
      .update(users)
      .set({
        banned: false,
        bannedAt: null,
        bannedBy: null,
        bannedReason: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, id));

    // 審計 P2-12:審計日誌
    await auditService.log({
      ...auditActor(request),
      action: "user.unban",
      targetType: "user",
      targetId: id,
      afterData: { banned: false },
    });

    return { message: "已解除黑名單", id, banned: false };
  });

  // ─── 訂單管理(人工對帳確認收款) ───
  fastify.get("/orders", async (request) => {
    const { status } = request.query as { status?: string };
    // join users 帶 email,方便後台辨識(訂單表只有 userId)
    const list = await db
      .select({
        id: orders.id,
        userId: orders.userId,
        email: users.email,
        merchantOrderNo: orders.merchantOrderNo,
        tier: orders.tier,
        mcpPlan: orders.mcpPlan,
        amount: orders.amount,
        cycle: orders.cycle,
        paymentMethod: orders.paymentMethod,
        status: orders.status,
        newebpayTradeNo: orders.newebpayTradeNo,
        newebpayRespondCode: orders.newebpayRespondCode,
        paidAt: orders.paidAt,
        tierExpiresAt: orders.tierExpiresAt,
        createdAt: orders.createdAt,
        updatedAt: orders.updatedAt,
      })
      .from(orders)
      .leftJoin(users, eq(orders.userId, users.id))
      .where(status ? eq(orders.status, status as any) : undefined)
      .orderBy(desc(orders.createdAt));
    return { orders: list };
  });

  fastify.post("/orders/:id/confirm", async (request) => {
    const { id } = request.params as { id: string };
    const order = await db.select().from(orders).where(eq(orders.id, id)).limit(1);
    if (!order[0]) throw Errors.userNotFound();
    if (order[0].status === "paid") return { message: "訂單已收款", order: order[0] };
    if (order[0].status !== "pending") throw Errors.validation(`訂單狀態為 ${order[0].status}`);

    const paidAt = new Date();
    const cycleDays = CYCLE_DAYS[order[0].cycle as string] || 30;
    // 審計 P2-7:條件更新(status='pending')+ rowCount — 並發 confirm/notify 只開通一次
    const result = await db.update(orders).set({
      status: "paid",
      paidAt,
      newebpayRespondCode: "00", // 人工確認收款視同成功
      tierExpiresAt: new Date(paidAt.getTime() + cycleDays * 24 * 60 * 60 * 1000),
      updatedAt: new Date(),
    }).where(and(eq(orders.id, id), eq(orders.status, "pending")));
    if (result.rowCount !== 1) {
      return { message: "訂單狀態已變更,略過", order: { id, status: order[0].status } };
    }
    await applyPaidTier(order[0].userId, order[0].tier, paidAt, order[0].cycle as any, order[0].mcpPlan);

    // 審計 P2-12:審計日誌(金流操作強制記錄)
    await auditService.log({
      ...auditActor(request),
      action: "order.confirm",
      targetType: "order",
      targetId: id,
      beforeData: { status: order[0].status, merchantOrderNo: order[0].merchantOrderNo },
      afterData: { status: "paid", amount: order[0].amount, tier: order[0].tier, cycle: order[0].cycle },
    });

    return { message: "已確認收款,會員已開通", order: { id, merchantOrderNo: order[0].merchantOrderNo, tier: order[0].tier, status: "paid" } };
  });

  // ─── 審計日誌查詢(審計 P2-12) ───
  fastify.get("/audit-logs", async (request) => {
    const { action, page = "1", limit = "50" } = request.query as { action?: string; page?: string; limit?: string };
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const offset = (pageNum - 1) * limitNum;

    const totalRows = await db
      .select({ count: sql<number>`count(*)` })
      .from(adminAuditLogs)
      .where(action ? eq(adminAuditLogs.action, action) : undefined);
    const total = Number(totalRows[0]?.count || 0);

    const logs = await db
      .select()
      .from(adminAuditLogs)
      .where(action ? eq(adminAuditLogs.action, action) : undefined)
      .orderBy(desc(adminAuditLogs.createdAt))
      .limit(limitNum)
      .offset(offset);

    return { logs, pagination: { page: pageNum, limit: limitNum, total, totalPages: Math.ceil(total / limitNum) } };
  });

  // ─── 收款與客服設定(業主填寫) ───
  fastify.get("/settings", async () => {
    return settingsService.getAll();
  });

  fastify.put("/settings", async (request) => {
    const body = request.body as Record<string, string>;
    if (!body || typeof body !== "object") {
      throw Errors.validation("請提供設定值");
    }
    const saved = await settingsService.setAll(body);
    return { message: "設定已儲存", settings: saved };
  });

  fastify.get("/sessions", async () => {
    const activeSessionsList = await db
      .select({
        id: sessions.id,
        userId: sessions.userId,
        userAgent: sessions.userAgent,
        ipAddress: sessions.ipAddress,
        expiresAt: sessions.expiresAt,
        createdAt: sessions.createdAt,
      })
      .from(sessions)
      .where(gt(sessions.expiresAt, new Date()))
      .orderBy(desc(sessions.createdAt))
      .limit(100);

    return { sessions: activeSessionsList };
  });

  // ─── 申請審核 ───
  const applicationsListSchema = z.object({
    status: z.enum(["pending", "approved", "rejected", "suspended"]).optional(),
    page: z.string().optional().default("1"),
    limit: z.string().optional().default("20"),
  });

  const rejectSchema = z.object({
    reason: z.string().min(1, "請填寫拒絕原因").max(2000),
  });

  fastify.get("/applications", async (request) => {
    const query = applicationsListSchema.parse(request.query);
    const page = parseInt(query.page);
    const limit = parseInt(query.limit);
    return applicationService.list(query.status, page, limit);
  });

  fastify.post("/applications/:id/approve", async (request) => {
    const { id } = request.params as { id: string };
    const adminId = (request as { user?: { userId?: string } }).user?.userId;
    if (!adminId) {
      throw Errors.forbidden();
    }
    return applicationService.approve(id, adminId);
  });

  fastify.post("/applications/:id/reject", async (request) => {
    const { id } = request.params as { id: string };
    const adminId = (request as { user?: { userId?: string } }).user?.userId;
    if (!adminId) {
      throw Errors.forbidden();
    }
    const result = rejectSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    return applicationService.reject(id, adminId, result.data.reason);
  });

  /**
   * GET /api/v1/admin/platforms/bindings — 列出所有 user_platforms 綁定
   *   - 支援分頁(預設 50/頁)
   *   - 搜尋:依 user email
   *   - 平台過濾:line / telegram / discord
   */
  const listBindingsQuerySchema = z.object({
    page: z.string().optional().default("1"),
    limit: z.string().optional().default("50"),
    search: z.string().optional(),
    platform: z.enum(["line", "telegram", "discord"]).optional(),
  });

  fastify.get("/platforms/bindings", async (request) => {
    const result = listBindingsQuerySchema.safeParse(request.query);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    const { page, limit, search, platform } = result.data;
    const pageNum = parseInt(page);
    const limitNum = Math.min(parseInt(limit), 200);
    const offset = (pageNum - 1) * limitNum;

    const conditions = [];
    if (platform) {
      conditions.push(eq(userPlatforms.platform, platform));
    }
    if (search) {
      conditions.push(like(users.email, `%${search}%`));
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const bindings = await db
      .select({
        userId: users.id,
        email: users.email,
        displayName: users.displayName,
        membershipTier: users.membershipTier,
        platform: userPlatforms.platform,
        platformUserId: userPlatforms.platformUserId,
        platformDisplayName: userPlatforms.displayName,
        linkedAt: userPlatforms.linkedAt,
      })
      .from(userPlatforms)
      .innerJoin(users, eq(userPlatforms.userId, users.id))
      .where(whereClause)
      .orderBy(desc(userPlatforms.linkedAt))
      .limit(limitNum)
      .offset(offset);

    const [{ total }] = await db
      .select({ total: count() })
      .from(userPlatforms)
      .innerJoin(users, eq(userPlatforms.userId, users.id))
      .where(whereClause);

    return {
      bindings,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    };
  });

  /**
   * GET /api/v1/admin/platforms/bindings/stats — 統計各平台綁定數
   */
  fastify.get("/platforms/bindings/stats", async () => {
    const all = await db.select().from(userPlatforms);
    return {
      total: all.length,
      byPlatform: {
        line: all.filter((b) => b.platform === "line").length,
        telegram: all.filter((b) => b.platform === "telegram").length,
        discord: all.filter((b) => b.platform === "discord").length,
      },
    };
  });

  /**
   * DELETE /api/v1/admin/platforms/bind/:userId/:platform/:platformUserId
   *   - admin 強制解除特定 user 的特定平台綁定
   */
  const unbindByAdminParamsSchema = z.object({
    userId: z.string().min(1),
    platform: z.enum(["line", "telegram", "discord"]),
    platformUserId: z.string().min(1),
  });

  fastify.delete<{ Params: { userId: string; platform: string; platformUserId: string } }>(
    "/platforms/bind/:userId/:platform/:platformUserId",
    async (request, reply) => {
      const result = unbindByAdminParamsSchema.safeParse(request.params);
      if (!result.success) {
        throw zodValidationError(result.error);
      }
      const ok = await userPlatformRepository.unlinkPlatform(
        result.data.userId,
        result.data.platform as Platform,
        result.data.platformUserId
      );
      if (!ok) {
        reply.code(404);
        return { error: { code: "BINDING_NOT_FOUND", message: "找不到此綁定" } };
      }
      return { ok: true };
    }
  );

  /**
   * POST /api/v1/admin/platforms/bind — 管理員代客建立平台綁定（2026-09-22 新增）
   *
   * 用途：付款確認後管理員直接替會員完成 Telegram/Discord/LINE 綁定，
   * 不必等對方自己登入 dashboard 產生 bind token。
   * 平台帳號的唯一性由 linkPlatform 保證（跨會員重複 → 422）。
   * 註：Telegram Bot API 無法用 @username 查使用者 numeric id（僅公開頻道/群組可），
   *     因此本端點要求傳 numeric platform_user_id；若對方已在 bot 互動過，
   *     優先用 /users/:userId/bind-link 產生一鍵連結，讓對方自己完成。
   */
  const adminBindSchema = z
    .object({
      user_id: z.string().min(1).optional(),
      email: z.string().email().optional(),
      platform: z.enum(["telegram", "discord", "line"]),
      platform_user_id: z.string().min(1).max(255),
      display_name: z.string().max(100).optional(),
    })
    .refine((v) => Boolean(v.user_id || v.email), { message: "需提供 user_id 或 email" });

  fastify.post("/platforms/bind", async (request, reply) => {
    const parsed = adminBindSchema.safeParse(request.body);
    if (!parsed.success) {
      throw zodValidationError(parsed.error);
    }
    const { user_id, email, platform, platform_user_id, display_name } = parsed.data;

    const target = await db
      .select()
      .from(users)
      .where(user_id ? eq(users.id, user_id) : eq(users.email, email as string))
      .limit(1);
    if (!target[0]) {
      reply.code(404);
      return { error: { code: "USER_NOT_FOUND", message: "找不到該會員" } };
    }

    try {
      const row = await userPlatformRepository.linkPlatform(
        target[0].id,
        platform as Platform,
        platform_user_id,
        display_name,
      );
      await auditService.log({
        ...auditActor(request),
        action: "platform.bind",
        targetType: "user_platform",
        targetId: `${target[0].id}:${platform}:${platform_user_id}`,
        afterData: { platform, platformUserId: platform_user_id, displayName: display_name },
      });
      return {
        ok: true,
        binding: {
          userId: row.userId,
          email: target[0].email,
          platform: row.platform,
          platformUserId: row.platformUserId,
          displayName: row.displayName,
          linkedAt: row.linkedAt,
        },
      };
    } catch (e: any) {
      reply.code(422);
      return { error: { code: "PLATFORM_BIND_FAILED", message: e?.message || "綁定失敗" } };
    }
  });

  /**
   * POST /api/v1/admin/users/:userId/bind-link — 管理員代客產生「一鍵綁定」連結（2026-09-22 新增）
   *
   * 用途：管理員把連結交給會員（LINE / Email / 口頭），對方在 Telegram 點一下即完成綁定；
   * 對方不需要知道自己的 numeric id，也不需要登入 dashboard。
   * 重用既有 bind-token（一次性、短效）與 /platforms/internal/bind-token/redeem。
   */
  fastify.post("/users/:userId/bind-link", async (request) => {
    const { userId } = request.params as { userId: string };
    const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!userRows[0]) {
      throw Errors.userNotFound();
    }
    const { token, expiresAt } = await bindTokenService.create(userId);
    await auditService.log({
      ...auditActor(request),
      action: "platform.bind_link_issued",
      targetType: "user",
      targetId: userId,
      afterData: { expiresAt, telegram: true },
    });
    return {
      ok: true,
      token,
      expiresAt,
      email: userRows[0].email,
      deepLinks: {
        telegram: `https://t.me/atlas_bind_bot?start=bind_${token}`,
      },
    };
  });

  /**
   * POST /api/v1/admin/users/:userId/bind-invite — 管理員寄送綁定邀請信（2026-09-22 新增）
   *
   * 用途：管理員不必自己辨識/轉貼連結 —— 系統直接把一次性 deep link 寄到會員註冊信箱。
   * 同時仍回傳連結，方便用 LINE / 電話等管道補送。
   */
  fastify.post("/users/:userId/bind-invite", async (request) => {
    const { userId } = request.params as { userId: string };
    const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    const user = userRows[0];
    if (!user) {
      throw Errors.userNotFound();
    }
    const { token, expiresAt } = await bindTokenService.create(userId);
    const deepLink = `https://t.me/atlas_bind_bot?start=bind_${token}`;

    let emailSent = false;
    let emailError: string | null = null;
    try {
      await sendBindInviteEmail(user.email, user.name ?? user.displayName ?? null, deepLink, expiresAt);
      emailSent = true;
    } catch (e: any) {
      emailError = e?.message || "寄信失敗";
    }

    await auditService.log({
      ...auditActor(request),
      action: "platform.bind_invite_sent",
      targetType: "user",
      targetId: userId,
      afterData: { expiresAt, emailSent, emailError },
    });

    return { ok: true, email: user.email, deepLink, expiresAt, emailSent, emailError };
  });

  /**
   * POST /api/v1/admin/users/:userId/platforms/unbind — 解除該會員所有平台綁定（2026-09-22 新增）
   *
   * 用途：管理端一次清掉某會員的 Telegram/Discord/LINE 綁定（例如綁錯帳號、會員要求換帳號）。
   */
  fastify.post("/users/:userId/platforms/unbind", async (request, reply) => {
    const { userId } = request.params as { userId: string };
    const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!userRows[0]) {
      reply.code(404);
      return { error: { code: "USER_NOT_FOUND", message: "找不到該會員" } };
    }
    const rows = await db.select().from(userPlatforms).where(eq(userPlatforms.userId, userId));
    const removed: string[] = [];
    for (const row of rows) {
      const ok = await userPlatformRepository.unlinkPlatform(userId, row.platform as Platform, row.platformUserId);
      if (ok) removed.push(`${row.platform}:${row.platformUserId}`);
    }
    await auditService.log({
      ...auditActor(request),
      action: "platform.unbind_all",
      targetType: "user",
      targetId: userId,
      beforeData: { bindings: removed },
    });
    return { ok: true, removed };
  });

  /**
   * POST /api/v1/admin/users/:userId/vip-room/suspend — 暫停該會員的 VIP 房（2026-09-22 新增）
   *
   * 與 release 的差別：暫停**保留池內群組指派**（續訂可原房恢復），只是房間不列為 active。
   * 到期政策（settings.vip_expiry_policy）預設也是走這條「暫停保留」。
   */
  fastify.post("/users/:userId/vip-room/suspend", async (request, reply) => {
    const { userId } = request.params as { userId: string };
    const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!userRows[0]) {
      reply.code(404);
      return { error: { code: "USER_NOT_FOUND", message: "找不到該會員" } };
    }
    const result = await suspendVipRoomForUser(userId, "管理員手動暫停");
    if (!result.ok) {
      reply.code(409);
      return { ok: false, reason: result.reason || "暫停失敗" };
    }
    await auditService.log({
      ...auditActor(request),
      action: "vip_room.suspend",
      targetType: "user",
      targetId: userId,
      afterData: { channelId: result.room?.channelId ?? null },
    });
    return { ok: true, channelId: result.room?.channelId ?? null };
  });

  /**
   * POST /api/v1/admin/users/:userId/vip-room/revoke — 解除（收回）該會員的 VIP 房（2026-09-22 新增）
   *
   * 與 suspend / release 的差別：
   *   suspend = 暫停（保留指派，續訂可原房恢復）
   *   release = 釋放（歸還池子，房間紀錄保留為 closed）
   *   revoke  = **解除/收回**：歸還池子 **且刪除該筆房間紀錄**（audit log 保留完整快照可追溯）
   */
  fastify.post("/users/:userId/vip-room/revoke", async (request, reply) => {
    const { userId } = request.params as { userId: string };
    const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!userRows[0]) {
      reply.code(404);
      return { error: { code: "USER_NOT_FOUND", message: "找不到該會員" } };
    }
    const snapshot = await getVipRoomByUserId(userId);
    if (!snapshot) {
      reply.code(409);
      return { ok: false, reason: "該會員沒有 VIP 房紀錄可解除" };
    }
    const released = await releaseVipRoomForUser(userId, "管理員解除（收回）");
    await db.delete(vipRooms).where(eq(vipRooms.id, snapshot.id));
    await auditService.log({
      ...auditActor(request),
      action: "vip_room.revoke",
      targetType: "user",
      targetId: userId,
      beforeData: {
        roomId: snapshot.id,
        channelId: snapshot.channelId,
        tier: snapshot.tier,
        status: snapshot.status,
        inviteLink: snapshot.inviteLink,
      },
      afterData: { releasedChannelId: released.releasedChannelId ?? null, deletedRoomId: snapshot.id },
    });
    return { ok: true, deletedRoomId: snapshot.id, releasedChannelId: released.releasedChannelId ?? null };
  });

  /**
   * POST /api/v1/admin/users/:userId/vip-room/release — 釋放該會員佔用的池內群組（2026-09-22 新增）
   *
   * 用途：指派是單向的，若會員被刪除/降級/開錯房，管理員需要把預建群組回收再給下一位。
   * 行為：池內群組回 available（清 assigned_to），並把 vip_rooms 該筆標為 closed。
   * 註：不會刪除 Telegram 群組本身，也不會踢人；只是把「正式佔用」釋放。
   * 對照：暫停（suspend）保留指派、續訂可原房恢復；釋放（release）則歸還池子。
   */
  fastify.post("/users/:userId/vip-room/release", async (request, reply) => {
    const { userId } = request.params as { userId: string };
    const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!userRows[0]) {
      reply.code(404);
      return { error: { code: "USER_NOT_FOUND", message: "找不到該會員" } };
    }
    const roomBefore = await getVipRoomByUserId(userId);
    const released = await releaseVipRoomForUser(userId, "管理員手動釋放");
    const room = roomBefore;
    await auditService.log({
      ...auditActor(request),
      action: "vip_room.release",
      targetType: "user",
      targetId: userId,
      beforeData: { channelId: room?.channelId ?? null, roomStatus: room?.status ?? null },
      afterData: { released: released.ok ? released.releasedChannelId : null, reason: released.reason ?? null },
    });
    if (!released.ok) {
      reply.code(409);
      return { ok: false, reason: released.reason || "釋放失敗" };
    }
    return { ok: true, releasedChannelId: released.releasedChannelId };
  });

  // ─── VIP 私人頻道管理(pro/platinum 權益;docs/vip-room.md) ───

  /**
   * GET /api/v1/admin/vip-rooms — 列出所有 VIP room(含 user email/tier/狀態)
   */
  fastify.get("/vip-rooms", async () => {
    const rooms = await db
      .select({
        id: vipRooms.id,
        userId: vipRooms.userId,
        email: users.email,
        tier: vipRooms.tier,
        membershipExpiresAt: users.membershipExpiresAt,
        platform: vipRooms.platform,
        channelId: vipRooms.channelId,
        inviteLink: vipRooms.inviteLink,
        status: vipRooms.status,
        notifySentAt: vipRooms.notifySentAt,
        lastError: vipRooms.lastError,
        createdAt: vipRooms.createdAt,
        // 2026-09-22：一併帶出群組標題，讓管理員不必面對裸 ID（標題來源：pool 註冊時由 Bot API 取得）
        channelTitle: vipRoomPool.title,
      })
      .from(vipRooms)
      .innerJoin(users, eq(vipRooms.userId, users.id))
      .leftJoin(vipRoomPool, eq(vipRoomPool.channelId, vipRooms.channelId))
      .orderBy(desc(vipRooms.createdAt));
    return { rooms };
  });

  /**
   * GET /api/v1/admin/vip-rooms/:userId — 查單一 user 的 VIP room
   */
  fastify.get("/vip-rooms/:userId", async (request, reply) => {
    const { userId } = request.params as { userId: string };
    const room = await getVipRoomByUserId(userId);
    if (!room) {
      reply.code(404);
      return { error: { code: "VIP_ROOM_NOT_FOUND", message: "該 user 尚無 VIP 頻道記錄" } };
    }
    return { room };
  });

  /**
   * POST /api/v1/admin/users/:userId/vip-room/retry — 強制重試建立 + 通知
   *   - 用於:缺 token/綁定時記 pending,補齊後管理員手動重試
   */
  fastify.post("/users/:userId/vip-room/retry", async (request, reply) => {
    const { userId } = request.params as { userId: string };
    const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!userRows[0]) {
      throw Errors.userNotFound();
    }
    const result = await ensureVipRoomAndNotify(userId);
    if (!result.ok) {
      const code = result.skipped ? "NOT_VIP_TIER" : "VIP_ROOM_CREATE_FAILED";
      reply.code(result.skipped ? 400 : 502);
      return { ok: false, code, reason: result.reason || "建立失敗" };
    }
    return { ok: true, room: result.room, notify: result.notify };
  });


  // ─── VIP 預建群組池管理(全自動開通方案 A2;docs/vip-room.md) ───

  /**
   * GET /api/v1/admin/vip-rooms/pool — 列出預建群組池 + 統計
   */
  fastify.get("/vip-rooms/pool", async () => {
    const [groups, stats] = await Promise.all([listPoolGroups(), getPoolStats()]);
    // 2026-09-22：把 assigned_to 的裸 UUID 換成 email（管理端不該面對 UUID）
    const assigneeIds = groups.map((g) => g.assignedTo).filter((v): v is string => Boolean(v));
    const assignees = assigneeIds.length
      ? await db
          .select({ id: users.id, email: users.email })
          .from(users)
          .where(inArray(users.id, assigneeIds))
      : [];
    const emailById = new Map(assignees.map((u) => [u.id, u.email]));
    return {
      groups: groups.map((g) => ({
        ...g,
        assignedEmail: g.assignedTo ? emailById.get(g.assignedTo) ?? null : null,
      })),
      stats,
    };
  });

  /**
   * POST /api/v1/admin/vip-rooms/pool — 註冊一個預建群組進池
   *
   * Body: { channelId: "-1001234567890", title?: "VIP-01" }
   *
   * 全自動開通(方案 A2): 管理員在 Telegram App 預建私人群組 + bot 設為 admin,
   * 用本端點註冊進池(系統驗證 bot admin + 建 invite link 權限)。
   * 之後會員升 pro/platinum → 系統秒級從池分配,不需任何人工。
   */
  const addPoolSchema = z.object({
    channelId: z.string().min(1, "請提供 channel_id"),
    title: z.string().max(128).optional(),
    platform: z.enum(["telegram", "discord"]).optional(),
  });

  fastify.post("/vip-rooms/pool", async (request, reply) => {
    const result = addPoolSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    const poolResult = await addPoolGroup(result.data.channelId, {
      title: result.data.title,
      platform: result.data.platform,
    });
    if (!poolResult.ok) {
      reply.code(502);
      return { ok: false, reason: poolResult.reason || "註冊失敗" };
    }
    return { ok: true, group: poolResult.group, stats: await getPoolStats() };
  });

  /**
   * POST /api/v1/admin/vip-rooms/pool/auto-provision — MTProto 全自動建群補池(A1)
   *
   * Body: { platform?: "telegram" | "discord", count?: number (1-5, 預設 1) }
   *
   * 用業主帳號的 MTProto user session 自動建群 → bot admin → invite link →
   * 自動入池(available)。與 A2 預建池並存:預建池優先,池空 ensureVipRoom 也會自動補。
   * 節流: 每群間隔 VIP_ROOM_MT_PROTO_INTERVAL_MS(預設 10s)。
   * 需要登入驗證碼時回傳 needsCode(agent 向業主要 code 填 TG_LOGIN_CODE 重跑)。
   */
  const autoProvisionSchema = z.object({
    platform: z.enum(["telegram", "discord"]).optional(),
    count: z.number().int().min(1).max(5).optional(),
  });

  fastify.post("/vip-rooms/pool/auto-provision", async (request, reply) => {
    const parsed = autoProvisionSchema.safeParse(request.body);
    if (!parsed.success) {
      throw zodValidationError(parsed.error);
    }
    const result = await autoProvisionPool(parsed.data.platform || "telegram", parsed.data.count || 1);
    if (!result.ok) {
      reply.code(502);
      return { ok: false, platform: result.platform, requested: result.requested, created: result.created, failed: result.failed, stats: result.stats };
    }
    return { ok: true, platform: result.platform, requested: result.requested, created: result.created, failed: result.failed, stats: result.stats };
  });

  /**
   * DELETE /api/v1/admin/vip-rooms/pool/:id — 停用池內群組(不再分配)
   *   - assigned 的群組不可停用(需先解除/回收)
   */
  fastify.delete("/vip-rooms/pool/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await disablePoolGroup(id);
    if (!result.ok) {
      reply.code(400);
      return { ok: false, reason: result.reason };
    }
    return { ok: true, stats: await getPoolStats() };
  });

  /**
   * POST /api/v1/admin/vip-rooms/pool/:id/re-enable — 重新啟用被停用的群組
   */
  fastify.post("/vip-rooms/pool/:id/re-enable", async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await reEnablePoolGroup(id);
    if (!result.ok) {
      reply.code(400);
      return { ok: false, reason: result.reason };
    }
    return { ok: true, stats: await getPoolStats() };
  });

  /**
   * POST /api/v1/admin/users/:userId/vip-room/channel — 註冊手動建立的 Telegram 頻道
   *
   * 背景: Telegram Bot API 10.x 已移除 createSupergroup,bot 無法自動建群。
   *       管理員先在 Telegram App 手動建立私人群組 + 將 bot 加入並設為 admin,
   *       再用本端點註冊 channel_id → 系統自動: 驗證權限 → createChatInviteLink → 通知用戶。
   *
   * Body: { channelId: "-1001234567890" }
   */
  const registerChannelSchema = z.object({
    channelId: z.string().min(1, "請提供 Telegram channel_id"),
  });

  fastify.post("/users/:userId/vip-room/channel", async (request, reply) => {
    const { userId } = request.params as { userId: string };
    const result = registerChannelSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!userRows[0]) {
      throw Errors.userNotFound();
    }
    const roomResult = await registerVipRoomChannel(userId, result.data.channelId);
    if (!roomResult.ok) {
      const code = roomResult.skipped ? "NOT_VIP_TIER" : "VIP_ROOM_REGISTER_FAILED";
      reply.code(roomResult.skipped ? 400 : 502);
      return { ok: false, code, reason: roomResult.reason || "註冊失敗" };
    }
    // 註冊成功 → 通知用戶(graceful)
    const notify = await notifyVipRoomReady(userId);
    return { ok: true, room: roomResult.room, notify };
  });
}
