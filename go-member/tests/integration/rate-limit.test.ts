import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users } from "../../src/db/schema";
import { inArray } from "drizzle-orm";
import { redis } from "../../src/db/redis";
import type { FastifyInstance } from "fastify";

// per-email rate limit(審計 P2-1):forgot-password / register / apply
// NODE_ENV=test 時 middleware 會跳過,故本測試直接測 middleware 行為:
// 以 process.env.NODE_ENV 暫時切換驗證(測試環境預設跳過,需手動啟用)
let app: FastifyInstance;

describe("Email rate limit (審計 P2-1)", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    const keys = await redis.keys("rate-test:*");
    if (keys.length) await redis.del(...keys);
  });

  it("makeEmailRateLimit 在 window 內超過 max 回 429", async () => {
    const { makeEmailRateLimit } = await import("../../src/middleware/rate-limit");
    // 唯一 prefix:避免跨 ci-full run 殘留的 Redis key 影響斷言
    const prefix = `rate-test-${Date.now()}`;
    const handler = makeEmailRateLimit(prefix, 3, 60);
    // 模擬 request/reply
    const replies: number[] = [];
    const mkReq = () => ({ body: { email: "rl@test.local" } });
    const mkReply = () => ({
      status(code: number) { replies.push(code); return this; },
      send(body: any) { return body; },
    });
    // middleware 在 NODE_ENV=test 會跳過;暫時切 production 驗證邏輯
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      for (let i = 0; i < 4; i++) {
        await handler(mkReq() as any, mkReply() as any);
      }
    } finally {
      process.env.NODE_ENV = prev as string;
    }
    // 前 3 次不擋,第 4 次 429
    expect(replies.filter((c) => c === 429).length).toBe(1);
    // 清掉測試 key
    const keys = await redis.keys(`${prefix}:*`);
    if (keys.length) await redis.del(...keys);
  });
});
