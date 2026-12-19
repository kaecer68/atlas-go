import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users, sessions } from "../../src/db/schema";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

// 2026-09-08 靜默 SSO(Track C):/api/v1/auth/session + /api/v1/auth/sso-token
// atlas.goluck.uk 跨 origin 偵測會員登入狀態 + 取短期 access token 交換 atlas session。

let app: FastifyInstance;

describe("Silent SSO endpoints (session / sso-token)", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it("GET /auth/session 無 cookie → loggedIn:false", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/auth/session" });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).loggedIn).toBe(false);
  });

  it("POST /auth/sso-token 無 cookie → 401", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/sso-token" });
    expect(res.statusCode).toBe(401);
  });

  it("登入後:session 探測 loggedIn:true;sso-token 取得可用的 access token", async () => {
    // 1. mock OAuth 建立已驗證用戶並取得 session cookie
    const email = `sso-probe-${Date.now()}@test.local`;
    const loginRes = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oauth/mock-google/callback?email=${email}&name=SSO+Probe`,
    });
    expect(loginRes.statusCode).toBe(302);
    const setCookie = loginRes.headers["set-cookie"] as string | undefined;
    expect(setCookie).toBeTruthy();
    const refreshCookie = setCookie!.split(";")[0]; // go_member_refresh=...

    // 2. session 探測
    const probe = await app.inject({
      method: "GET",
      url: "/api/v1/auth/session",
      headers: { cookie: setCookie!.split(";")[0] },
    });
    expect(probe.statusCode).toBe(200);
    const probeBody = JSON.parse(probe.body);
    expect(probeBody.loggedIn).toBe(true);
    expect(probeBody.email).toBe(email);

    // 3. sso-token
    const tok = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sso-token",
      headers: { cookie: setCookie!.split(";")[0] },
    });
    expect(tok.statusCode).toBe(200);
    const tokBody = JSON.parse(tok.body);
    expect(tokBody.accessToken).toBeTruthy();
    expect(tokBody.email).toBe(email);

    // 4. token 可用於 /profile
    const prof = await app.inject({
      method: "GET",
      url: "/api/v1/profile",
      headers: { authorization: `Bearer ${tokBody.accessToken}` },
    });
    expect(prof.statusCode).toBe(200);

    // cleanup
    const [u] = await db.select().from(users).where(eq(users.email, email));
    if (u) {
      await db.delete(sessions).where(eq(sessions.userId, u.id));
      await db.delete(users).where(eq(users.id, u.id));
    }
  });
});
