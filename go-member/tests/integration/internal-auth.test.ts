import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users } from "../../src/db/schema";
import { inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

// 內部端點認證(審計 PR-5):X-Internal-Key 閘門測試
// 測試環境(非 production)未設 key → 放行(過渡策略);設定 key 後 → 必須相符
let app: FastifyInstance;
const createdEmails: string[] = [];
const prevKey = process.env.INTERNAL_API_KEY;

describe("Internal endpoint auth (X-Internal-Key)", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
    if (prevKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = prevKey;
  });

  it("未設 key(非 production 過渡)→ 仍可存取(向後相容)", async () => {
    delete process.env.INTERNAL_API_KEY;
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/internal/vip-room/00000000-0000-0000-0000-000000000000",
    });
    // 過渡放行:端點正常回應(404 表示沒該 user 的 room,而非 403 被擋)
    expect(res.statusCode).toBe(404);
  });

  it("設定 key 後:無 header → 403", async () => {
    process.env.INTERNAL_API_KEY = "test-internal-key-0123456789abcdef";
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/internal/vip-room/00000000-0000-0000-0000-000000000000",
    });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe("FORBIDDEN");
  });

  it("設定 key 後:錯誤 header → 403", async () => {
    process.env.INTERNAL_API_KEY = "test-internal-key-0123456789abcdef";
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/internal/vip-room/00000000-0000-0000-0000-000000000000",
      headers: { "x-internal-key": "wrong-key" },
    });
    expect(res.statusCode).toBe(403);
  });

  it("設定 key 後:正確 header → 放行(404 = 正常查詢結果)", async () => {
    process.env.INTERNAL_API_KEY = "test-internal-key-0123456789abcdef";
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/internal/vip-room/00000000-0000-0000-0000-000000000000",
      headers: { "x-internal-key": "test-internal-key-0123456789abcdef" },
    });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).error.code).toBe("VIP_ROOM_NOT_FOUND");
  });

  it("quota 內部端點同樣受保護", async () => {
    process.env.INTERNAL_API_KEY = "test-internal-key-0123456789abcdef";
    const noKey = await app.inject({
      method: "GET",
      url: "/api/v1/internal/quota/mcp?userId=x&tier=free",
    });
    expect(noKey.statusCode).toBe(403);
    const withKey = await app.inject({
      method: "GET",
      url: "/api/v1/internal/quota/mcp?userId=x&tier=free",
      headers: { "x-internal-key": "test-internal-key-0123456789abcdef" },
    });
    // 配額查詢正常執行(回應格式隨 service 實作,只要不是 403 即可)
    expect(withKey.statusCode).not.toBe(403);
  });
});
