import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { userPlatformRepository, type Platform } from "../repositories/user-platform.repository";
import { triggerVipRoomProvisioning } from "../services/vip-room.service";
import { bindTokenService } from "../services/bind-token.service";
import { Errors, zodValidationError } from "../utils/errors";
import { requireInternalKey } from "../middleware/internal-auth";

/**
 * 內部 API(給 bot 服務端用)— 走 /api/v1/platforms/internal/* 不需登入
 *
 * 等級模型改用「短時效 token」證明身份:
 *   - token 5 分鐘 TTL + 一次性 → 過期就失效
 *   - 未來可加 bot API key header 強化(目前 token 本身已足)
 *
 * 預期呼叫者: hermes-authz-bridge-bot、Telegram bot 服務、Discord bot 服務
 */
const SUPPORTED_PLATFORMS = ["line", "telegram", "discord"] as const;

const redeemSchema = z.object({
  token: z.string().min(1).max(128),
  platform: z.enum(SUPPORTED_PLATFORMS),
  platformUserId: z.string().min(1).max(255),
  displayName: z.string().min(1).max(100).optional(),
});

export default async function platformsInternalRoutes(
  fastify: FastifyInstance,
  _opts: FastifyPluginOptions
) {
  // 審計 PR-5:內部端點一律要求 X-Internal-Key(bot 服務需同步帶 key)
  fastify.addHook("preHandler", requireInternalKey);

  /**
   * POST /api/v1/platforms/internal/bind-token/redeem — bot redeem token + 寫入綁定
   *   - 流量:bot 收到 /start bind_<token> → 解析 token → 呼叫本 API
   *   - 1. Redeem token(一次性,拿 userId)
   *   - 2. linkPlatform(userId, platform, platformUserId, displayName)
   *   - 回傳:ok + userId + 綁定結果
   */
  fastify.post("/bind-token/redeem", async (request) => {
    const result = redeemSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    const { token, platform, platformUserId, displayName } = result.data;

    // 1. 兌換 token(一次性)
    const userId = await bindTokenService.redeem(token);
    if (!userId) {
      throw Errors.validation("綁定 token 無效或已過期,請在 dashboard 重新產生");
    }

    // 2. 寫入綁定
    try {
      const row = await userPlatformRepository.linkPlatform(
        userId,
        platform as Platform,
        platformUserId,
        displayName
      );
      // 2026-09-22：綁定成功後自動觸發 VIP 房開通（pro/platinum 且尚未開通者），
      // 免去管理員還要手動按「重試開通」的畫蛇添足步驟。fire-and-forget，不阻塞綁定回應。
      void triggerVipRoomProvisioning(userId);
      return {
        ok: true,
        userId,
        platform: row.platform,
        platformUserId: row.platformUserId,
        displayName: row.displayName,
        linkedAt: row.linkedAt,
      };
    } catch (e: any) {
      throw Errors.validation(e.message || "綁定失敗");
    }
  });
}
