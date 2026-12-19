import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users, sessions } from "../../src/db/schema";
import { eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
const createdUserIds: string[] = [];
const createdEmails: string[] = [];

async function clearSessions(userId: string) {
  await db.delete(sessions).where(eq(sessions.userId, userId));
}

describe("OAuth Login (Dev Mock)", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    if (createdUserIds.length > 0) {
      // 清 sessions first
      for (const id of createdUserIds) {
        await clearSessions(id);
      }
      await db.delete(users).where(inArray(users.id, createdUserIds));
    }
  });

  it("GET /api/v1/auth/oauth/google redirects to mock form when no client configured", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/auth/oauth/google",
    });
    // 302 → /api/v1/auth/oauth/mock-google
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toContain("/api/v1/auth/oauth/mock-google");
  });

  it("GET /oauth/authorize 未登入 → 302 到 /login(修復原本 404 的 /auth/login,審計 S1-3)", async () => {
    const { oauthClientRepository } = await import("../../src/repositories/oauth.repository");
    await oauthClientRepository.create({
      clientId: "s1-3-test-client",
      clientSecret: "test-secret",
      name: "S1-3 Test",
      redirectUris: ["http://localhost:3000/callback"],
      scopes: ["openid", "profile", "email"],
    });
    try {
      const res = await app.inject({
        method: "GET",
        url: "/oauth/authorize?client_id=s1-3-test-client&redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fcallback&response_type=code",
        headers: { host: "localhost:8093" },
      });
      expect(res.statusCode).toBe(302);
      const loc = res.headers.location as string;
      expect(loc.startsWith("/login?redirect=")).toBe(true);
    } finally {
      const { oauthClients } = await import("../../src/db/schema");
      const { eq } = await import("drizzle-orm");
      await db.delete(oauthClients).where(eq(oauthClients.clientId, "s1-3-test-client"));
    }
  });

  it("authorize 回跳剔除舊 token 參數(審計 S1-3 審查回饋 #24)", async () => {
    const { oauthClientRepository } = await import("../../src/repositories/oauth.repository");
    await oauthClientRepository.create({
      clientId: "s1-3-test-client-2",
      clientSecret: "test-secret",
      name: "S1-3 Test 2",
      redirectUris: ["http://localhost:3000/callback"],
      scopes: ["openid", "profile", "email"],
    });
    try {
      const res = await app.inject({
        method: "GET",
        url: "/oauth/authorize?client_id=s1-3-test-client-2&redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fcallback&response_type=code&token=OLDTOKEN123",
        headers: { host: "localhost:8093" },
      });
      expect(res.statusCode).toBe(302);
      const loc = res.headers.location as string;
      // 回跳 URL 不得包含舊 token(否則登入後重複參數 → array → 死流程)
      expect(loc).toContain("/login?redirect=");
      expect(loc).not.toContain("token=");
    } finally {
      const { oauthClients } = await import("../../src/db/schema");
      const { eq } = await import("drizzle-orm");
      await db.delete(oauthClients).where(eq(oauthClients.clientId, "s1-3-test-client-2"));
    }
  });

  it("PKCE 完整流程:authorize(code_challenge) → token(code_verifier)(審計 P2-3)", async () => {
    const { oauthClientRepository } = await import("../../src/repositories/oauth.repository");
    await oauthClientRepository.create({
      clientId: "pkce-test-client",
      clientSecret: "pkce-secret",
      name: "PKCE Test",
      redirectUris: ["http://localhost:3000/callback"],
      scopes: ["openid", "profile", "email"],
    });
    // 建 user + 登入拿 token
    const { hashPassword } = await import("../../src/utils/crypto");
    const pw = await hashPassword("TestPass123!");
    const [u] = await db.insert(users).values({
      email: `pkce-${Date.now()}@test.local`, passwordHash: pw, name: "PKCE",
      status: "approved", emailVerified: true, loginAttempts: 0,
    }).returning();
    const login = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { email: u.email, password: "TestPass123!" },
    });
    const accessToken = JSON.parse(login.body).accessToken;

    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    // SHA-256 challenge(RFC 7636 example)
    const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    try {
      // 1. authorize 帶 code_challenge
      const auth = await app.inject({
        method: "GET",
        url: `/oauth/authorize?client_id=pkce-test-client&redirect_uri=${encodeURIComponent("http://localhost:3000/callback")}&response_type=code&token=${accessToken}&code_challenge=${challenge}&code_challenge_method=S256`,
        headers: { host: "localhost:8093" },
      });
      expect(auth.statusCode).toBe(302);
      const code = new URL((auth.headers.location as string)).searchParams.get("code");
      expect(code).toBeTruthy();

      // 2. 正確 verifier → 200 + tokens
      const ok = await app.inject({
        method: "POST", url: "/oauth/token",
        payload: { grant_type: "authorization_code", code, client_id: "pkce-test-client", client_secret: "pkce-secret", redirect_uri: "http://localhost:3000/callback", code_verifier: verifier },
      });
      expect(ok.statusCode).toBe(200);
      expect(JSON.parse(ok.body).access_token).toBeTruthy();
    } finally {
      const { oauthClients } = await import("../../src/db/schema");
      const { eq } = await import("drizzle-orm");
      await db.delete(oauthClients).where(eq(oauthClients.clientId, "pkce-test-client"));
      await db.delete(users).where(eq(users.id, u.id));
    }
  });

  it("PKCE:錯誤 code_verifier → invalid_grant(審計 P2-3)", async () => {
    const { oauthClientRepository } = await import("../../src/repositories/oauth.repository");
    await oauthClientRepository.create({
      clientId: "pkce-test-client-2",
      clientSecret: "pkce-secret",
      name: "PKCE Test 2",
      redirectUris: ["http://localhost:3000/callback"],
      scopes: ["openid", "profile", "email"],
    });
    const { hashPassword } = await import("../../src/utils/crypto");
    const pw = await hashPassword("TestPass123!");
    const [u] = await db.insert(users).values({
      email: `pkce2-${Date.now()}@test.local`, passwordHash: pw, name: "PKCE2",
      status: "approved", emailVerified: true, loginAttempts: 0,
    }).returning();
    const login = await app.inject({
      method: "POST", url: "/api/v1/auth/login",
      payload: { email: u.email, password: "TestPass123!" },
    });
    const accessToken = JSON.parse(login.body).accessToken;
    const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    try {
      const auth = await app.inject({
        method: "GET",
        url: `/oauth/authorize?client_id=pkce-test-client-2&redirect_uri=${encodeURIComponent("http://localhost:3000/callback")}&response_type=code&token=${accessToken}&code_challenge=${challenge}&code_challenge_method=S256`,
        headers: { host: "localhost:8093" },
      });
      const code = new URL((auth.headers.location as string)).searchParams.get("code");

      // 錯誤 verifier → 400 invalid_grant
      const bad = await app.inject({
        method: "POST", url: "/oauth/token",
        payload: { grant_type: "authorization_code", code, client_id: "pkce-test-client-2", client_secret: "pkce-secret", redirect_uri: "http://localhost:3000/callback", code_verifier: "wrong-verifier-wrong-verifier-wrong-verifier-xx" },
      });
      expect(bad.statusCode).toBe(400);
      expect(JSON.parse(bad.body).error.code).toBe("INVALID_GRANT");

      // 缺 verifier → 400
      const none = await app.inject({
        method: "POST", url: "/oauth/token",
        payload: { grant_type: "authorization_code", code, client_id: "pkce-test-client-2", client_secret: "pkce-secret", redirect_uri: "http://localhost:3000/callback" },
      });
      expect(none.statusCode).toBe(400);
    } finally {
      const { oauthClients } = await import("../../src/db/schema");
      const { eq } = await import("drizzle-orm");
      await db.delete(oauthClients).where(eq(oauthClients.clientId, "pkce-test-client-2"));
      await db.delete(users).where(eq(users.id, u.id));
    }
  });

  it("PKCE token 換發支援 form-encoded(審查 32-3,防回歸)", async () => {
    const { oauthClientRepository } = await import("../../src/repositories/oauth.repository");
    await oauthClientRepository.create({
      clientId: "pkce-form-client", clientSecret: "form-secret", name: "PKCE Form",
      redirectUris: ["http://localhost:3000/callback"], scopes: ["openid", "profile", "email"],
    });
    const { hashPassword } = await import("../../src/utils/crypto");
    const pw = await hashPassword("TestPass123!");
    const [u] = await db.insert(users).values({
      email: `pkce-form-${Date.now()}@test.local`, passwordHash: pw, name: "F",
      status: "approved", emailVerified: true, loginAttempts: 0,
    }).returning();
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: u.email, password: "TestPass123!" } });
    const accessToken = JSON.parse(login.body).accessToken;
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    try {
      const auth = await app.inject({
        method: "GET",
        url: `/oauth/authorize?client_id=pkce-form-client&redirect_uri=${encodeURIComponent("http://localhost:3000/callback")}&response_type=code&token=${accessToken}&code_challenge=${challenge}&code_challenge_method=S256`,
        headers: { host: "localhost:8093" },
      });
      const code = new URL((auth.headers.location as string)).searchParams.get("code");
      // form-encoded(content-type: application/x-www-form-urlencoded)— RFC 6749 標準
      const res = await app.inject({
        method: "POST", url: "/oauth/token",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        payload: `grant_type=authorization_code&code=${code}&client_id=pkce-form-client&client_secret=form-secret&redirect_uri=${encodeURIComponent("http://localhost:3000/callback")}&code_verifier=${verifier}`,
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).access_token).toBeTruthy();
    } finally {
      const { oauthClients } = await import("../../src/db/schema");
      const { eq } = await import("drizzle-orm");
      await db.delete(oauthClients).where(eq(oauthClients.clientId, "pkce-form-client"));
      await db.delete(users).where(eq(users.id, u.id));
    }
  });

  it("GET /api/v1/auth/oauth/mock-google returns mock form HTML", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/auth/oauth/mock-google",
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    const html = response.body;
    expect(html).toContain("Dev Mock OAuth");
    expect(html).toContain('action="/api/v1/auth/oauth/mock-google/callback"');
  });

  it("GET /api/v1/auth/oauth/mock-google/callback creates new user and redirects with token", async () => {
    const email = "oauth-new@example.com";
    createdEmails.push(email);
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oauth/mock-google/callback?email=${email}&name=OAuth+New&redirect=/apply`,
      headers: { host: "localhost:8093" },
    });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toContain("/apply?token=");
    expect(response.headers.location).toContain("&new=true");

    // 確認 user 已建立
    const user = await db.select().from(users).where(eq(users.email, email)).limit(1);
    expect(user[0]).toBeDefined();
    expect(user[0].status).toBe("approved");
    expect(user[0].provider).toBe("google");
    expect(user[0].providerId).toBe(`mock-google-${email}`);
    expect(user[0].emailVerified).toBe(true);
    createdUserIds.push(user[0].id);

    // 確認 session 已建立
    const sess = await db.select().from(sessions).where(eq(sessions.userId, user[0].id));
    expect(sess.length).toBeGreaterThanOrEqual(1);
  });

  it("GET /api/v1/auth/oauth/mock-google/callback reuses existing user with new=true first time", async () => {
    const email = "oauth-existing@example.com";
    createdEmails.push(email);

    // 第一次:新用戶
    const r1 = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oauth/mock-google/callback?email=${email}&name=Existing`,
    });
    expect(r1.headers.location).toContain("&new=true");

    const user1 = await db.select().from(users).where(eq(users.email, email)).limit(1);
    createdUserIds.push(user1[0].id);

    // 第二次:已存在
    const r2 = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oauth/mock-google/callback?email=${email}&name=Existing`,
    });
    expect(r2.statusCode).toBe(302);
    expect(r2.headers.location).toContain("&new=false");
  });

  it("GET /api/v1/auth/oauth/mock-google/callback rejects banned user with 403", async () => {
    const email = "oauth-banned@example.com";
    createdEmails.push(email);

    // 建立用戶然後 ban
    const r1 = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oauth/mock-google/callback?email=${email}&name=Banned`,
    });
    expect(r1.statusCode).toBe(302);

    const user = await db.select().from(users).where(eq(users.email, email)).limit(1);
    createdUserIds.push(user[0].id);
    await db.update(users).set({ banned: true, bannedReason: "test" }).where(eq(users.id, user[0].id));

    // 嘗試再次 mock login — 應被擋
    const r2 = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oauth/mock-google/callback?email=${email}&name=Banned`,
    });
    expect(r2.statusCode).toBe(403);
  });

  it("GET /api/v1/auth/oauth/invalid-provider returns 400", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/auth/oauth/facebook",
    });
    expect(response.statusCode).toBe(400);
  });

  it("GET /api/v1/auth/oauth/google/callback without code/state returns 400", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/auth/oauth/google/callback",
    });
    expect(response.statusCode).toBe(400);
  });

  // 2026-09-07 回歸測試:LINE verify 端點要的是 id_token(JWT),不是 access_token。
  // 實測 bug:token exchange 成功後拿 access_token 打 verify → LINE 400。
  it("LINE real callback: token exchange → verify(id_token) → 302 發 token", async () => {
    // 1. 起 OAuth flow 拿 state(vitest env 已給 LINE_CLIENT_ID=test-line-client → configured)
    const start = await app.inject({ method: "GET", url: "/api/v1/auth/oauth/line" });
    expect(start.statusCode).toBe(302);
    const loc = start.headers.location as string;
    expect(loc).toContain("access.line.me");
    const state = new URL(loc).searchParams.get("state")!;
    expect(state).toBeTruthy();

    // 2. mock LINE token endpoint + verify endpoint,並捕捉 verify 收到的參數
    const verifyCalls: Record<string, string>[] = [];
    const mockFetch = vi.fn(async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.includes("api.line.me/oauth2/v2.1/token")) {
        return new Response(
          JSON.stringify({ access_token: "line-at", id_token: "fake.line.idtoken", token_type: "Bearer" }),
          { status: 200 }
        );
      }
      if (url.includes("api.line.me/oauth2/v2.1/verify")) {
        verifyCalls.push(Object.fromEntries(new URLSearchParams(init.body)));
        return new Response(
          JSON.stringify({ sub: "line-e2e-sub-1", name: "Line E2E", email: "line-e2e@test.local" }),
          { status: 200 }
        );
      }
      throw new Error("unexpected fetch: " + url);
    });
    vi.stubGlobal("fetch", mockFetch);

    try {
      // 3. callback
      const cb = await app.inject({
        method: "GET",
        url: `/api/v1/auth/oauth/line/callback?code=line-code&state=${state}`,
      });
      expect(cb.statusCode).toBe(302);
      expect(cb.headers.location).toContain("/apply-success?token=");

      // 4. 關鍵斷言:verify 端點收到的是 id_token,不是 access_token
      expect(verifyCalls.length).toBe(1);
      expect(verifyCalls[0].id_token).toBe("fake.line.idtoken");
      expect(verifyCalls[0].client_id).toBe("test-line-client");

      // 5. 用戶已建立且綁定
      const { db } = await import("../../src/db/index");
      const { users } = await import("../../src/db/schema");
      const { eq } = await import("drizzle-orm");
      const [u] = await db.select().from(users).where(eq(users.email, "line-e2e@test.local"));
      expect(u).toBeDefined();
      expect(u.provider).toBe("line");
      expect(u.providerId).toBe("line-e2e-sub-1");
      // cleanup
      const { sessions } = await import("../../src/db/schema");
      await db.delete(sessions).where(eq(sessions.userId, u.id));
      await db.delete(users).where(eq(users.id, u.id));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
