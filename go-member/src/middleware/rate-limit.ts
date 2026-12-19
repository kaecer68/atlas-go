import type { FastifyInstance } from "fastify";
import { rateLimitStore } from "../db/redis";
import { Errors } from "../utils/errors";

export async function setupRateLimit(fastify: FastifyInstance) {
  // 測試環境跳過全站 rate limit:測試密集 inject(IP 60/min)會誤觸 429,
  // 造成 flaky(如 banned.test.ts)。production 維持 60/min 防濫用。
  if (process.env.NODE_ENV === "test") return;

  await fastify.register(import("@fastify/rate-limit"), {
    max: 60,
    timeWindow: "1 minute",
    keyGenerator: (request) => request.ip,
    errorResponseBuilder: () => {
      return Errors.rateLimitExceeded().toJSON();
    },
  });
}

/**
 * per-email 速率限制 factory(審計 P2-1/P2-2):login/forgot-password/register/apply
 * 共用同一 Redis 計數機制,避免濫用(email 枚舉、SMTP 灌爆、暴力破解)。
 * 測試環境跳過(vitest 會密集呼叫同 email)。
 */
export function makeEmailRateLimit(prefix: string, max: number, windowSeconds = 60) {
  return async function emailRateLimitHandler(request: any, reply: any) {
    const email = request.body?.email;
    if (!email) return;
    if (process.env.NODE_ENV === "test") return;

    const key = `${prefix}:${email}`;
    const { count } = await rateLimitStore.increment(key, windowSeconds);
    if (count > max) {
      reply.status(429);
      return reply.send(Errors.rateLimitExceeded().toJSON());
    }
  };
}

export const loginRateLimit = makeEmailRateLimit("login", 5, 60);

/**
 * per-IP 速率限制 factory(審計 P2-2):補 per-email 之外的維度,
 * 防止分散 email 攻擊單一來源 IP。
 */
export function makeIpRateLimit(prefix: string, max: number, windowSeconds = 60) {
  return async function ipRateLimitHandler(request: any, reply: any) {
    if (process.env.NODE_ENV === "test") return;
    const ip = request.ip;
    if (!ip) return;
    const key = `${prefix}:ip:${ip}`;
    const { count } = await rateLimitStore.increment(key, windowSeconds);
    if (count > max) {
      reply.status(429);
      return reply.send(Errors.rateLimitExceeded().toJSON());
    }
  };
}
