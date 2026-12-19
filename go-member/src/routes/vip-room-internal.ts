import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { users } from "../db/schema";
import { getVipRoomByChannel, getVipRoomByUserId } from "../services/vip-room.service";
import { requireInternalKey } from "../middleware/internal-auth";

// VIP tier(有資格建立私人頻道)— 與 vip-room.service.ts VIP_TIERS 對齊
const VIP_TIERS = new Set(["pro", "platinum"]);

/**
 * 內部 VIP room 查詢 API(給 hermes-authz / atlas 等服務)— 走 /api/v1/internal/vip-room/*
 *
 * 用途: hermes-authz 判定 chat.vip.room 時,把 channel_id 填入 VIP_CHAT_IDS 白名單;
 *       或任何內部服務要查某 user 的 VIP 頻道資訊。
 *
 * 多平台(2026-08-20): 支援 ?platform=telegram|discord 過濾(hermes-authz 會依
 *       平台判定 chat.vip.room 時帶 platform);缺省回第一筆(向後相容)。
 *
 * 安全: 與 /api/v1/internal/quota 同模式 — 不需登入,完全信任內網。
 *       (未來若要強化,加 internal API key header / IP allowlist)
 */

/**
 * 查無 room 時,依 user tier 決定回 pending 或 404:
 *   - pro/platinum(有 VIP 資格)→ 200 + status:"pending"(頻道尚未建立)
 *   - free/basic(無資格)→ 404 VIP_ROOM_NOT_FOUND
 *   - user 不存在 → 404 VIP_ROOM_NOT_FOUND
 */
/** 解析 platform query 參數(僅接受 telegram/discord;其它值視同未指定) */
function parsePlatform(raw?: string): "telegram" | "discord" | undefined {
  if (raw === "telegram" || raw === "discord") return raw;
  return undefined;
}

async function resolveRoomStatus(
  userId: string,
  reply: { status: (code: number) => unknown }
): Promise<unknown> {
  const userRows = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  const user = userRows[0];

  if (user && VIP_TIERS.has(user.membershipTier)) {
    // 有資格但頻道未建立 — 回 pending(讓 hermes-authz 知道「還沒好」而非「無權限」)
    return {
      room: {
        userId,
        tier: user.membershipTier,
        platform: null,
        channelId: null,
        inviteLink: null,
        status: "pending",
        reason: "該 tier 有 VIP 資格但頻道尚未建立(需 bot token 自動建立或 admin 手動註冊)",
        createdAt: null,
      },
    };
  }

  reply.status(404);
  return { error: { code: "VIP_ROOM_NOT_FOUND", message: "該 user 尚無 VIP 頻道記錄" } };
}

/** 序列化 room 給 API 回傳(多路由共用, 保持欄位一致) */
function toRoomJson(room: NonNullable<Awaited<ReturnType<typeof getVipRoomByUserId>>>) {
  return {
    userId: room.userId,
    tier: room.tier,
    platform: room.platform,
    channelId: room.channelId,
    inviteLink: room.inviteLink,
    status: room.status,
    notifySentAt: room.notifySentAt,
    createdAt: room.createdAt,
  };
}

export default async function vipRoomInternalRoutes(
  fastify: FastifyInstance,
  _opts: FastifyPluginOptions
) {
  // 審計 PR-5:內部端點一律要求 X-Internal-Key(production fail-closed;非 production 未設 key 暫放行)
  fastify.addHook("preHandler", requireInternalKey);
  /**
   * GET /api/v1/internal/vip-room/by-channel/:channelId?platform=telegram|discord
   *   - 依頻道 id 反查是否為 VIP room(H1 根治: hermes-authz fail-closed 用)
   *   - 回傳 room(含 owner userId / channel_id / status); 查無 → 404 VIP_ROOM_NOT_FOUND
   *   - 安全: 與本檔其它內部端點同模式(信任內網); PR-5 internal-key 強化另行合併
   */
  fastify.get("/by-channel/:channelId", async (request, reply) => {
    const result = z
      .object({ channelId: z.string().min(1) })
      .safeParse(request.params);
    if (!result.success) {
      const error = result.error.errors[0];
      reply.status(400);
      return { error: { code: "VALIDATION_ERROR", message: error.message, field: error.path.join(".") } };
    }
    const platform = request.query && typeof request.query === "object"
      ? (request.query as { platform?: string }).platform
      : undefined;
    const room = await getVipRoomByChannel(result.data.channelId, parsePlatform(platform));
    if (!room) {
      reply.status(404);
      return { error: { code: "VIP_ROOM_NOT_FOUND", message: "該 channel 不是 VIP room" } };
    }
    return { room: toRoomJson(room) };
  });

  /**
   * GET /api/v1/internal/vip-room/:userId
   *   - 回傳該 user 的 VIP room(含 channel_id / invite_link / status)
   *   - 找不到 room → 404 VIP_ROOM_NOT_FOUND
   */
  fastify.get("/:userId", async (request, reply) => {
    const result = z.object({ userId: z.string().min(1) }).safeParse(request.params);
    if (!result.success) {
      const error = result.error.errors[0];
      reply.status(400);
      return { error: { code: "VALIDATION_ERROR", message: error.message, field: error.path.join(".") } };
    }
    // ?platform=telegram|discord(hermes-authz 依平台查;缺省回第一筆)
    const platform = request.query && typeof request.query === "object"
      ? (request.query as { platform?: string }).platform
      : undefined;
    const room = await getVipRoomByUserId(result.data.userId, parsePlatform(platform));
    if (!room) {
      return resolveRoomStatus(result.data.userId, reply);
    }
    return { room: toRoomJson(room) };
  });

  /**
   * GET /api/v1/internal/vip-room?userId=xxx(查詢參數版,與 quota 風格一致)
   */
  fastify.get("/", async (request, reply) => {
    const result = z.object({ userId: z.string().min(1) }).safeParse(request.query);
    if (!result.success) {
      const error = result.error.errors[0];
      reply.status(400);
      return { error: { code: "VALIDATION_ERROR", message: error.message, field: error.path.join(".") } };
    }
    const platform = (request.query as { platform?: string }).platform;
    const room = await getVipRoomByUserId(result.data.userId, parsePlatform(platform));
    if (!room) {
      return resolveRoomStatus(result.data.userId, reply);
    }
    return { room: toRoomJson(room) };
  });
}
