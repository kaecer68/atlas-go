import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users, adminAuditLogs } from "../../src/db/schema";
import { eq, and, inArray } from "drizzle-orm";
import { hashPassword } from "../../src/utils/crypto";
import type { FastifyInstance } from "fastify";

// issue #1776 Phase 2:admin「資料通道 Keys」代理路由
//   - 認證邊界:未登入 401 / 非 admin 403(驗收 3)
//   - 代理:GET/PUT 轉發到 atlas,帶 ATLAS_API_KEY(Bearer) + ATLAS_ADMIN_KEY(X-Admin-Key)
//   - 審計:PUT 寫 audit log,且絕不記 key 本身
//   - env 未設:503(fail-closed,避免裸代理)

let app: FastifyInstance;
const createdEmails: string[] = [];

const FAKE_ATLAS_KEYS = { apiKey: "atlas-service-key-0001", adminKey: "atlas-admin-key-0000001" };
let lastAtlasRequest: { method: string; url: string; headers: Record<string, string>; body: unknown } | null = null;
let atlasResponse: { status: number; json: unknown } = { status: 200, json: { keys: [] } };

function stubAtlasFetch() {
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
    lastAtlasRequest = {
      method: (init?.method ?? "GET") as string,
      url: String(url),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(init.body as string) : null,
    };
    return new Response(JSON.stringify(atlasResponse.json), { status: atlasResponse.status });
  }));
}

async function createUser(email: string, role = "user"): Promise<string> {
  const passwordHash = await hashPassword("TestPass123!");
  const [u] = await db.insert(users).values({
    email, passwordHash, name: "Channels Test", status: "approved", emailVerified: true,
    loginAttempts: 0, role: role as any,
  }).returning();
  createdEmails.push(email);
  return u.id;
}

async function login(email: string): Promise<string> {
  const res = await app.inject({
    method: "POST", url: "/api/v1/auth/login",
    payload: { email, password: "TestPass123!" },
  });
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.body).accessToken;
}

describe("admin channel-keys proxy (#1776 Phase 2)", () => {
  beforeAll(async () => {
    app = await buildApp();
    process.env.ATLAS_API_KEY = FAKE_ATLAS_KEYS.apiKey;
    process.env.ATLAS_ADMIN_KEY = FAKE_ATLAS_KEYS.adminKey;
    stubAtlasFetch();
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    delete process.env.ATLAS_API_KEY;
    delete process.env.ATLAS_ADMIN_KEY;
    await app.close();
    if (createdEmails.length) await db.delete(users).where(inArray(users.email, createdEmails));
    await db.delete(adminAuditLogs).where(and(
      eq(adminAuditLogs.action, "atlas.channel_key.update"),
      eq(adminAuditLogs.targetType, "atlas_channel_key"),
    ));
  });

  it("未登入 → 401", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/admin/atlas/channel-keys" });
    expect(res.statusCode).toBe(401);
  });

  it("非 admin → 403", async () => {
    await createUser("channels-plain@test.local");
    const token = await login("channels-plain@test.local");
    const res = await app.inject({
      method: "GET", url: "/api/v1/admin/atlas/channel-keys",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it("admin GET → 代理到 atlas,帶雙認證 header", async () => {
    await createUser("channels-admin@test.local", "admin");
    const token = await login("channels-admin@test.local");
    atlasResponse = { status: 200, json: { keys: [{ provider: "finmind", masked_key: "****0001", source: "db" }], encryption_enabled: true } };
    const res = await app.inject({
      method: "GET", url: "/api/v1/admin/atlas/channel-keys",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.keys).toHaveLength(1);
    expect(body.keys[0].provider).toBe("finmind");
    expect(lastAtlasRequest!.url).toContain("/api/admin/channel-keys");
    expect(lastAtlasRequest!.headers.Authorization).toBe(`Bearer ${FAKE_ATLAS_KEYS.apiKey}`);
    expect(lastAtlasRequest!.headers["X-Admin-Key"]).toBe(FAKE_ATLAS_KEYS.adminKey);
  });

  it("admin PUT → 轉發 body + 寫審計(不記 key 本身)", async () => {
    const token = await login("channels-admin@test.local");
    atlasResponse = { status: 200, json: { status: "ok", key: { provider: "fugle", masked_key: "****7777" } } };
    const res = await app.inject({
      method: "PUT", url: "/api/v1/admin/atlas/channel-keys/fugle",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      payload: { api_key: "new-fugle-key-9999" },
    });
    expect(res.statusCode).toBe(200);
    expect(lastAtlasRequest!.method).toBe("PUT");
    expect(lastAtlasRequest!.url).toContain("/api/admin/channel-keys/fugle");
    expect((lastAtlasRequest!.body as any).api_key).toBe("new-fugle-key-9999");

    // 審計:action + actor;key 明文與遮罩都不得出現在 log
    const logs = await db.select().from(adminAuditLogs).where(and(
      eq(adminAuditLogs.action, "atlas.channel_key.update"),
      eq(adminAuditLogs.targetId, "fugle"),
    ));
    expect(logs.length).toBeGreaterThan(0);
    const raw = JSON.stringify(logs);
    expect(raw).not.toContain("new-fugle-key-9999");
    expect(raw).not.toContain("****7777");
  });

  it("key 太短 → 400(不會打到 atlas)", async () => {
    const token = await login("channels-admin@test.local");
    lastAtlasRequest = null;
    const res = await app.inject({
      method: "PUT", url: "/api/v1/admin/atlas/channel-keys/finmind",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      payload: { api_key: "short" },
    });
    expect(res.statusCode).toBe(400);
    expect(lastAtlasRequest).toBeNull();
  });

  it("atlas 5xx → 狀態碼原樣透傳", async () => {
    const token = await login("channels-admin@test.local");
    atlasResponse = { status: 503, json: { error: "ATLAS_SECRET_STORE_KEY not set" } };
    const res = await app.inject({
      method: "PUT", url: "/api/v1/admin/atlas/channel-keys/finmind",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      payload: { api_key: "whatever-key-1234" },
    });
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body).error).toContain("ATLAS_SECRET_STORE_KEY");
  });

  it("ATLAS_* env 未設 → 503(fail-closed,不裸代理)", async () => {
    delete process.env.ATLAS_API_KEY;
    delete process.env.ATLAS_ADMIN_KEY;
    const token = await login("channels-admin@test.local");
    const res = await app.inject({
      method: "GET", url: "/api/v1/admin/atlas/channel-keys",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(503);
  });
});
