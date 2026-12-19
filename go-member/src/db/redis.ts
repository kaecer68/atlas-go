import Redis from "ioredis";
import { env } from "../config";

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 3,
  enableReadyCheck: true,
});

redis.on("error", (err) => {
  console.error("Redis connection error:", err);
});

redis.on("connect", () => {
  console.log("Redis connected");
});

export class RedisSessionStore {
  private prefix = "session:";

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await redis.setex(`${this.prefix}${key}`, ttlSeconds, value);
  }

  async get(key: string): Promise<string | null> {
    return redis.get(`${this.prefix}${key}`);
  }

  async del(key: string): Promise<void> {
    await redis.del(`${this.prefix}${key}`);
  }

  async exists(key: string): Promise<boolean> {
    const result = await redis.exists(`${this.prefix}${key}`);
    return result === 1;
  }
}

export class RedisRateLimitStore {
  private prefix = "ratelimit:";

  async increment(key: string, windowSeconds: number): Promise<{ count: number; ttl: number }> {
    const fullKey = `${this.prefix}${key}`;
    const multi = redis.multi();
    multi.incr(fullKey);
    multi.ttl(fullKey);
    const results = await multi.exec();

    if (!results) {
      return { count: 1, ttl: windowSeconds };
    }

    const count = (results[0]?.[1] as number) || 1;
    let ttl = (results[1]?.[1] as number) || -1;

    if (ttl === -1) {
      await redis.expire(fullKey, windowSeconds);
      ttl = windowSeconds;
    }

    return { count, ttl };
  }

  async reset(key: string): Promise<void> {
    await redis.del(`${this.prefix}${key}`);
  }
}

export const sessionStore = new RedisSessionStore();
export const rateLimitStore = new RedisRateLimitStore();
