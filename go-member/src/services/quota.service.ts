import { redis } from "../db/redis";

/**
 * Phase 4 — Quota 服務(SSOT 對位 atlas-index/docs/business/_tier-matrix.md §1.1)
 *
 * 兩個獨立配額維度:
 *   - MCP daily quota(atlas-mcp 工具呼叫)— free=20 / silver=200 / gold=1000 / platinum=無限
 *   - Group chat weekly quota(社群發言則數)— free=3/week / 銀以上=無限
 *
 * 設計:
 *   - Redis counter + TTL(到期自動歸零)
 *   - 用 userId 作 key prefix 區分 user
 *   - 內部路由 prefix /api/v1/internal/quota (no auth, 內網呼叫)
 *   - atlas-mcp / atlas-chat 端打這些 endpoint 查額度 + 記錄使用
 *
 * 安全:
 *   - 此模組設計為「信任內部呼叫者」(atlas-mcp, atlas-chat)
 *   - 未來可加 internal API key header 強化
 */

const TIERS = ["free", "basic", "pro", "platinum"] as const;
export type Tier = (typeof TIERS)[number];

// SSOT-ANCHOR mcp_limits:free=20,basic=200,pro=1000,platinum=inf
const MCP_LIMITS: Record<Tier, number> = {
  free: 20,
  basic: 200,
  pro: 1000,
  platinum: Number.POSITIVE_INFINITY,
};

// SSOT-ANCHOR chat_limits:free=3,basic=inf,pro=inf,platinum=inf
const CHAT_LIMITS: Record<Tier, number> = {
  free: 3,
  basic: Number.POSITIVE_INFINITY,
  pro: Number.POSITIVE_INFINITY,
  platinum: Number.POSITIVE_INFINITY,
};

export class QuotaService {
  // ─── MCP Daily Quota ──────────────────────────────────────

  /**
   * 取得用戶 MCP 每日配額狀態
   * @returns { tier, used, limit, remaining, resetAt }
   */
  async getMcpQuota(userId: string, tier: Tier): Promise<{
    tier: Tier;
    used: number;
    limit: number;
    remaining: number;
    resetAt: string;
  }> {
    const limit = MCP_LIMITS[tier];
    const key = `mcp:daily:${userId}`;
    const ttl = await redis.ttl(key);
    const used = parseInt((await redis.get(key)) || "0", 10);
    const resetAt = ttl > 0
      ? new Date(Date.now() + ttl * 1000).toISOString()
      : new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    return {
      tier,
      used,
      limit: limit === Number.POSITIVE_INFINITY ? -1 : limit, // -1 = 無限
      remaining: limit === Number.POSITIVE_INFINITY ? -1 : Math.max(0, limit - used),
      resetAt,
    };
  }

  /**
   * 原子遞增計數器(審計 S1-4):檢查額度 + INCR + EXPIRE 在單一 Lua script 內完成,
   * 並發 N 個請求不會同時通過 used >= limit 檢查(原先 get→check→incr 非原子會超賣)。
   * @returns allowed - false = 超過額度(未計數)
   */
  private async atomicIncr(key: string, limit: number, ttlSeconds: number): Promise<boolean> {
    // 無限額度:仍記錄(用於監控),不需檢查
    if (limit === Number.POSITIVE_INFINITY) {
      const multi = redis.multi();
      multi.incr(key);
      multi.expire(key, ttlSeconds);
      await multi.exec();
      return true;
    }
    const script = `
      local limit = tonumber(ARGV[1])
      local used = tonumber(redis.call('GET', KEYS[1]) or '0')
      if used >= limit then return 0 end
      redis.call('INCR', KEYS[1])
      redis.call('EXPIRE', KEYS[1], ARGV[2])
      return 1
    `;
    const result = await redis.eval(script, 1, key, String(limit), String(ttlSeconds));
    return result === 1;
  }

  /**
   * 記錄一次 MCP 工具呼叫(返回是否成功)
   * @returns { allowed, quota } - allowed=false 代表超過額度,quota 為當前狀態
   */
  async recordMcpCall(userId: string, tier: Tier): Promise<{
    allowed: boolean;
    quota: Awaited<ReturnType<QuotaService["getMcpQuota"]>>;
  }> {
    const key = `mcp:daily:${userId}`;
    const allowed = await this.atomicIncr(key, MCP_LIMITS[tier], 24 * 60 * 60);
    return { allowed, quota: await this.getMcpQuota(userId, tier) };
  }

  // ─── Group Chat Weekly Quota ───────────────────────────────

  /**
   * 取得用戶群組發言配額(每週)
   */
  async getChatQuota(userId: string, tier: Tier): Promise<{
    tier: Tier;
    used: number;
    limit: number;
    remaining: number;
    resetAt: string;
  }> {
    const limit = CHAT_LIMITS[tier];
    const key = `chat:weekly:${userId}`;
    const ttl = await redis.ttl(key);
    const used = parseInt((await redis.get(key)) || "0", 10);
    const resetAt = ttl > 0
      ? new Date(Date.now() + ttl * 1000).toISOString()
      : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    return {
      tier,
      used,
      limit: limit === Number.POSITIVE_INFINITY ? -1 : limit,
      remaining: limit === Number.POSITIVE_INFINITY ? -1 : Math.max(0, limit - used),
      resetAt,
    };
  }

  /**
   * 記錄一次群組發言
   */
  async recordChatMessage(userId: string, tier: Tier): Promise<{
    allowed: boolean;
    quota: Awaited<ReturnType<QuotaService["getChatQuota"]>>;
  }> {
    const key = `chat:weekly:${userId}`;
    const allowed = await this.atomicIncr(key, CHAT_LIMITS[tier], 7 * 24 * 60 * 60);
    return { allowed, quota: await this.getChatQuota(userId, tier) };
  }

  // ─── admin / 測試用 helpers ────────────────────────────────

  async resetMcpQuota(userId: string): Promise<void> {
    await redis.del(`mcp:daily:${userId}`);
  }

  async resetChatQuota(userId: string): Promise<void> {
    await redis.del(`chat:weekly:${userId}`);
  }
}

export const quotaService = new QuotaService();
