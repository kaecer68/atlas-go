import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { userPlatformRepository, type Platform } from "../repositories/user-platform.repository";
import { socialAuthService } from "../services/social-auth.service";
import { bindTokenService } from "../services/bind-token.service";
import { authenticate } from "../middleware/authenticate";
import { requireInternalKey } from "../middleware/internal-auth";
import { Errors, zodValidationError } from "../utils/errors";

const SUPPORTED_PLATFORMS = ["line", "telegram", "discord"] as const;

const bindSchema = z.object({
  platform: z.enum(SUPPORTED_PLATFORMS),
  // 平台用戶 id(line userId / telegram 數字 / discord 雪花 ID)
  platformUserId: z.string().min(1).max(255),
  displayName: z.string().min(1).max(100).optional(),
});

const bindDiscordSchema = z.object({
  // Discord OAuth 完成後回傳的 code
  code: z.string().min(1),
  redirectUri: z.string().url(),
});

const unbindParamsSchema = z.object({
  platform: z.enum(SUPPORTED_PLATFORMS),
  platformUserId: z.string().min(1),
});

export default async function platformsRoutes(
  fastify: FastifyInstance,
  _opts: FastifyPluginOptions
) {
  // 全部需要登入
  fastify.addHook("preHandler", authenticate);

  /**
   * GET /api/v1/platforms/list — 列出自己已綁定的平台
   */
  fastify.get("/list", async (request) => {
    const userId = (request as any).user?.userId;
    if (!userId) throw Errors.unauthorized();
    const rows = await userPlatformRepository.listForUser(userId);
    return {
      platforms: rows.map((r) => ({
        platform: r.platform,
        platformUserId: r.platformUserId,
        displayName: r.displayName,
        linkedAt: r.linkedAt,
      })),
    };
  });

  /**
   * POST /api/v1/platforms/bind — 直接綁定(審計 P2-6:限內部服務使用)
   *   - 原先任一登入用戶可預綁 victim 的 platformUserId(UNIQUE 阻斷 victim 綁定)
   *   - 現在要求 X-Internal-Key(bot 走 /bind-token/redeem,admin 走 admin 端點)
   */
  fastify.post("/bind", { preHandler: [requireInternalKey] }, async (request) => {
    const result = bindSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    const userId = (request as any).user?.userId;
    if (!userId) throw Errors.unauthorized();

    const { platform, platformUserId, displayName } = result.data;
    const row = await userPlatformRepository.linkPlatform(
      userId,
      platform as Platform,
      platformUserId,
      displayName
    );
    return {
      platform: row.platform,
      platformUserId: row.platformUserId,
      displayName: row.displayName,
      linkedAt: row.linkedAt,
    };
  });

  /**
   * POST /api/v1/platforms/bind/discord — Discord OAuth 完成後的綁定
   *   - 用 code 換 Discord user id,然後綁到當前 user
   *   - 需要 DISCORD_CLIENT_ID + DISCORD_CLIENT_SECRET 已設定
   */
  fastify.post("/bind/discord", async (request) => {
    const result = bindDiscordSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    const userId = (request as any).user?.userId;
    if (!userId) throw Errors.unauthorized();

    const { code, redirectUri } = result.data;
    const discordInfo = await socialAuthService.discordIdentify(code, redirectUri);
    const row = await userPlatformRepository.linkPlatform(
      userId,
      "discord",
      discordInfo.platformUserId,
      discordInfo.displayName
    );
    return {
      platform: row.platform,
      platformUserId: row.platformUserId,
      displayName: row.displayName,
      linkedAt: row.linkedAt,
    };
  });

  /**
   * POST /api/v1/platforms/bind-token — 產生短時效綁定 token
   *   - 已登入用戶呼叫 → 拿到 token + 各平台 deep link
   *   - 用户用 deep link 觸發 bot → bot 拿 token 換 userId
   *
   * 流程:
   *   1. dashboard 點「綁定 Telegram」
   *   2. POST /api/v1/platforms/bind-token → { token, expiresAt, deepLinks: { telegram: "https://t.me/atlas_bind_bot?start=bind_<token>", discord: "https://discord.com/..." } }
   *   3. 用戶點 deep link → bot 收到 /start bind_<token>
   *   4. bot 內部打 POST /api/v1/platforms/bind-token/redeem { token, platform: "telegram", platformUserId: <from.id>, displayName }
   *   5. 後端 redeem token → 拿到 userId → 寫入綁定
   */
  fastify.post("/bind-token", async (request) => {
    const userId = (request as any).user?.userId;
    if (!userId) throw Errors.unauthorized();

    const { token, expiresAt } = await bindTokenService.create(userId);

    // 各平台 deep link pattern(業主之後會替換成真實 bot/URL)
    return {
      token,
      expiresAt,
      deepLinks: {
        telegram: `https://t.me/atlas_bind_bot?start=bind_${token}`,
        // Discord 使用 OAuth(flow 不同,由 dashboard 導向 OAuth URL)
        discord: "/bind/discord",
      },
      instructions: {
        telegram: "點開連結後在 Telegram 內啟動 atlas-bot,token 將自動被 bot 兌換並完成綁定。",
        discord: "點按鈕啟動 Discord OAuth,授權後會把 Discord 帳號綁定到這個會員。",
      },
    };
  });

  /**
   * DELETE /api/v1/platforms/bind/:platform/:platformUserId — 解除綁定
   */
  fastify.delete<{ Params: { platform: string; platformUserId: string } }>(
    "/bind/:platform/:platformUserId",
    async (request, reply) => {
      const result = unbindParamsSchema.safeParse(request.params);
      if (!result.success) {
        throw zodValidationError(result.error);
      }
      const userId = (request as any).user?.userId;
      if (!userId) throw Errors.unauthorized();

      const ok = await userPlatformRepository.unlinkPlatform(
        userId,
        result.data.platform as Platform,
        result.data.platformUserId
      );
      if (!ok) {
        reply.code(404);
        return { error: { code: "PLATFORM_BINDING_NOT_FOUND", message: "找不到此綁定" } };
      }
      return { ok: true };
    }
  );
}
