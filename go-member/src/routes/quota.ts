import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { quotaService, type Tier } from "../services/quota.service";
import { Errors, zodValidationError } from "../utils/errors";
import { requireInternalKey } from "../middleware/internal-auth";
import { db } from "../db";
import { users } from "../db/schema";
import { eq } from "drizzle-orm";

/**
 * 內部 Quota API(給 atlas-mcp / atlas-chat 內部呼叫)— 走 /api/v1/internal/quota/*
 *
 * 安全:
 *   - 不需要登入,完全信任內網
 *   - 未來加 internal API key header(IP allowlist 或 shared secret)
 *   - 設計簡單,atlas 那邊 service-to-service 呼叫
 *
 * Tier 必須由呼叫方提供(從 gRPC GetMembership 拿),不驗證 — 因為這是內部 API
 */

const tierSchema = z.enum(["free", "basic", "pro", "platinum"]);
const TIER_SET = new Set<string>(["free", "basic", "pro", "platinum"]);

/**
 * 審計 S1-4:tier 一律由伺服器從 DB 解析(不接受呼叫方自報,防止 free 用戶
 * 自報 tier=platinum 繞過配額)。呼叫方只需提供 userId(原本的 tier 參數
 * 保留解析但被忽略,atlas-mcp 可停止送)。
 */
async function resolveUserTier(userId: string): Promise<Tier> {
  const rows = await db
    .select({ membershipTier: users.membershipTier, membershipExpiresAt: users.membershipExpiresAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!rows[0]) throw Errors.userNotFound();
  const { membershipTier, membershipExpiresAt } = rows[0];
  // 過期會員視同 free
  if (membershipExpiresAt && new Date(membershipExpiresAt) < new Date()) return "free";
  return TIER_SET.has(membershipTier) ? (membershipTier as Tier) : "free";
}

export default async function quotaRoutes(
  fastify: FastifyInstance,
  _opts: FastifyPluginOptions
) {
  // 審計 PR-5:內部端點一律要求 X-Internal-Key(production fail-closed)
  fastify.addHook("preHandler", requireInternalKey);

  /**
   * GET /api/v1/internal/quota/mcp?userId=xxx&tier=basic
   *   - 查 MCP daily 配額狀態
   */
  fastify.get("/mcp", async (request) => {
    const result = z.object({
      userId: z.string().min(1),
      tier: tierSchema.optional(), // 相容:保留解析但不信任(審計 S1-4)
    }).safeParse(request.query);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    const tier = await resolveUserTier(result.data.userId);
    return quotaService.getMcpQuota(result.data.userId, tier);
  });

  /**
   * POST /api/v1/internal/quota/mcp/record
   *   - atlas-mcp 每次工具呼叫後打這支
   *   - 回傳 { allowed, quota } — allowed=false 表示超過額度,atlas-mcp 應擋掉
   */
  fastify.post("/mcp/record", async (request) => {
    const result = z.object({
      userId: z.string().min(1),
      tier: tierSchema.optional(), // 相容:保留解析但不信任(審計 S1-4)
    }).safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    const tier = await resolveUserTier(result.data.userId);
    return quotaService.recordMcpCall(result.data.userId, tier);
  });

  /**
   * GET /api/v1/internal/quota/chat?userId=xxx&tier=free
   *   - 查群組發言 weekly 配額狀態
   */
  fastify.get("/chat", async (request) => {
    const result = z.object({
      userId: z.string().min(1),
      tier: tierSchema.optional(), // 相容:保留解析但不信任(審計 S1-4)
    }).safeParse(request.query);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    const tier = await resolveUserTier(result.data.userId);
    return quotaService.getChatQuota(result.data.userId, tier);
  });

  /**
   * POST /api/v1/internal/quota/chat/record
   *   - atlas-chat 收到群組訊息時打這支
   *   - 回傳 allowed=false 表示超過額度,atlas-chat 應拒絕該訊息
   */
  fastify.post("/chat/record", async (request) => {
    const result = z.object({
      userId: z.string().min(1),
      tier: tierSchema.optional(), // 相容:保留解析但不信任(審計 S1-4)
    }).safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    const tier = await resolveUserTier(result.data.userId);
    return quotaService.recordChatMessage(result.data.userId, tier);
  });
}
