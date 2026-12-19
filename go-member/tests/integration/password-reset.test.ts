import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import type { FastifyInstance } from "fastify";

// 2026-08-24 UI audit P3：密碼重設 UI 補齊 — 驗證 /reset-password 頁面、
// forgot-password / reset-password 端點行為（安全路徑：不存在的 email 不回洩漏、
// 無效 token 明確報錯）。
let app: FastifyInstance;

describe("Password reset flow", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it("GET /reset-password 提供設定新密碼頁面", async () => {
    const res = await app.inject({ method: "GET", url: "/reset-password?token=abc" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain("設定");
    expect(res.body).toContain("新密碼");
  });

  it("POST /api/v1/auth/forgot-password 缺 email → 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/forgot-password",
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it("POST /api/v1/auth/forgot-password 不存在的 email → 200 且不洩漏帳號存在性", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/forgot-password",
      payload: { email: "definitely-not-exist-" + Date.now() + "@test.local" },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).message).toContain("如果該電子郵件存在");
  });

  it("POST /api/v1/auth/reset-password 無效 token → 明確錯誤", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/reset-password",
      payload: { token: "invalid-token", newPassword: "NewPass1234" },
    });
    expect(res.statusCode).toBe(400);
  });

  // 2026-09 dev fallback:未設 SMTP 時 forgot-password 回 devResetUrl,
  // 讓「忘記密碼 → 設定新密碼 → 新密碼登入」在本地可完整驗證(修「忘記密碼無效」)。
  it("dev fallback:未設 SMTP 時回 devResetUrl,可用它重設密碼後登入", async () => {
    // 1. 用 dev mock OAuth 建立一個 approved 用戶(ENABLE_DEV_MOCKS=true 於 vitest env)
    const email = `pwreset-dev-${Date.now()}@test.local`;
    const mockRes = await app.inject({
      method: "GET",
      url: `/api/v1/auth/oauth/mock-google/callback?email=${email}&name=PW+Reset+Dev`,
    });
    expect(mockRes.statusCode).toBe(302);

    // 2. forgot-password → 回應應含 devResetUrl(測試環境未設 SMTP)
    const forgotRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/forgot-password",
      payload: { email },
    });
    expect(forgotRes.statusCode).toBe(200);
    const forgotBody = JSON.parse(forgotRes.body);
    expect(forgotBody.message).toContain("如果該電子郵件存在");
    expect(typeof forgotBody.devResetUrl).toBe("string");
    expect(forgotBody.devResetUrl).toContain("/reset-password?token=");

    // 3. 用 devResetUrl 裡的 token 重設密碼
    const resetToken = new URL(forgotBody.devResetUrl).searchParams.get("token")!;
    const resetRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/reset-password",
      payload: { token: resetToken, newPassword: "NewPass1234" },
    });
    expect(resetRes.statusCode).toBe(200);

    // 4. token 一次性:同一 token 重用 → 400
    const reuseRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/reset-password",
      payload: { token: resetToken, newPassword: "OtherPass5678" },
    });
    expect(reuseRes.statusCode).toBe(400);

    // 5. 新密碼可登入
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email, password: "NewPass1234" },
    });
    expect(loginRes.statusCode).toBe(200);
    expect(JSON.parse(loginRes.body).accessToken).toBeTruthy();

    // cleanup
    const { db } = await import("../../src/db/index");
    const { users, sessions } = await import("../../src/db/schema");
    const { eq } = await import("drizzle-orm");
    const [u] = await db.select().from(users).where(eq(users.email, email));
    if (u) {
      await db.delete(sessions).where(eq(sessions.userId, u.id));
      await db.delete(users).where(eq(users.id, u.id));
    }
  });
});
