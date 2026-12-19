import { randomBytes } from "crypto";
import { redis } from "../db/redis";

/**
 * Phase 3 — Bot 綁定 token
 *
 * 用途:已登入用戶在 dashboard 點「綁定 Telegram/Discord」, 後端產生短時效 token,
 *       組出 deep link(如 https://t.me/<bot>?start=bind_<token>)讓用戶點擊。
 *       Telegram bot 收到 /start bind_<token> → 透過 redeemBindToken(token) 拿到 userId,
 *       然後打 POST /api/v1/platforms/bind 寫入綁定。
 *
 * 安全設計:
 *   - token 32 chars (base64url, 24 bytes random) → 不可猜
 *   - TTL 5 分鐘(短時效)
 *   - 一次性:redeem 後立即從 Redis 刪除,不可重用
 *   - 綁定 platform 後回傳 userId,bot 用此呼叫 linkPlatform(userId, ...)
 *
 * 不用 JWT 的原因:避免過期、撤銷、簽章等複雜性;Redis 短時效 + 一次性就夠。
 */

const TOKEN_PREFIX = "bind-token:";
const TOKEN_TTL_SECONDS = 5 * 60; // 5 分鐘

export class BindTokenService {
  /**
   * 產生短時效 bind token(預設 5 分鐘)。
   * 同一個 user 可以同時有多個有效 token(多平台同時綁)。
   */
  async create(userId: string, ttlSeconds: number = TOKEN_TTL_SECONDS): Promise<{
    token: string;
    expiresAt: string;
  }> {
    // 24 bytes random → 32 chars base64url(無 padding)
    const token = randomBytes(24).toString("base64url");
    const expiresAtMs = Date.now() + ttlSeconds * 1000;
    await redis.setex(`${TOKEN_PREFIX}${token}`, ttlSeconds, userId);
    return {
      token,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /**
   * 一次性 redeem:返回 userId 並立刻刪除 token(防重用)。
   * 無效 / 過期 / 已用 → 回傳 null。
   */
  async redeem(token: string): Promise<string | null> {
    const key = `${TOKEN_PREFIX}${token}`;
    // 用 MULTI 確保 GET + DEL 原子性
    const multi = redis.multi();
    multi.get(key);
    multi.del(key);
    const results = await multi.exec();
    if (!results) return null;
    const userId = results[0]?.[1] as string | null;
    return userId || null;
  }

  /**
   * 查詢 token 是否存在(peek,不消耗)— 給 admin 工具用。
   */
  async peek(token: string): Promise<{ userId: string; ttlSeconds: number } | null> {
    const key = `${TOKEN_PREFIX}${token}`;
    const multi = redis.multi();
    multi.get(key);
    multi.ttl(key);
    const results = await multi.exec();
    if (!results) return null;
    const userId = results[0]?.[1] as string | null;
    const ttl = results[1]?.[1] as number;
    if (!userId || ttl <= 0) return null;
    return { userId, ttlSeconds: ttl };
  }
}

export const bindTokenService = new BindTokenService();
