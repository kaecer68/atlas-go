import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users } from "../../src/db/schema";
import { eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
const createdEmails: string[] = [];

describe("Application Flow", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  it("should submit a new application with required fields and return approved status (default whitelist)", async () => {
    const email = "app-submit@example.com";
    createdEmails.push(email);
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: {
        email,
        password: "TestPass123!",
        name: "測試顯示名稱",
        phone: "0912345678",
        gender: "prefer_not_to_say",
      },
    });

    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.status).toBe("approved");
    expect(body.email).toBe(email);
    expect(body.message).toContain("歡迎");
  });

  it("should submit application without optional fields (phone/gender) and be immediately usable", async () => {
    const email = "app-minimal@example.com";
    createdEmails.push(email);
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: {
        email,
        password: "TestPass123!",
        name: "極簡申請",
      },
    });

    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.status).toBe("approved");
  });

  it("should reject invalid application (bad email)", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: {
        email: "not-an-email",
        password: "TestPass123!",
        name: "測試",
      },
    });

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("should reject weak password on application", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: {
        email: "weak-pw@example.com",
        password: "short",
        name: "測試",
      },
    });

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("8 碼純字母密碼被拒(審計 S1-7:需含字母與數字)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email: "no-digit@example.com", password: "aaaaaaaa", name: "測試" },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error.message).toContain("數字");
  });

  it("8 碼純數字密碼被拒(審計 S1-7)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email: "no-letter@example.com", password: "12345678", name: "測試" },
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error.message).toContain("字母");
  });

  it("缺欄位錯誤訊息為中文「此欄位為必填」(審計 S1-11)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email: "missing-name@example.com", password: "TestPass123!" },
    });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.message).toBe("此欄位為必填");
    expect(body.error.field).toBe("name");
  });

  it("should reject empty name (顯示名稱為必填)", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: {
        email: "no-name@example.com",
        password: "TestPass123!",
        name: "",
      },
    });

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("should reject invalid gender enum", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: {
        email: "bad-gender@example.com",
        password: "TestPass123!",
        name: "測試",
        gender: "unknown",
      },
    });

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("should reject duplicate application", async () => {
    const email = "app-dup@example.com";
    createdEmails.push(email);

    await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email, password: "TestPass123!", name: "第一次" },
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email, password: "TestPass123!", name: "重複申請" },
    });

    expect(response.statusCode).toBe(409);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("EMAIL_ALREADY_EXISTS");
  });

  it("申請的顯示名稱會寫入 display_name(審計 S1-5)", async () => {
    const email = `display-name-${Date.now()}@example.com`;
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email, password: "TestPass123!", name: "資料流測試員" },
    });
    expect(res.statusCode).toBe(201);
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email, password: "TestPass123!" },
    });
    const token = JSON.parse(login.body).accessToken;
    const profile = await app.inject({
      method: "GET",
      url: "/api/v1/profile",
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = JSON.parse(profile.body);
    expect(body.displayName).toBe("資料流測試員");
  });

  it("JWT claims 與 /profile /membership 一致(審計 S1-6:trial→basic)", async () => {
    const email = `jwt-consist-${Date.now()}@example.com`;
    await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email, password: "TestPass123!", name: "一致性測試" },
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email, password: "TestPass123!" },
    });
    const body = JSON.parse(login.body);
    // JWT 內宣告
    const payload = JSON.parse(Buffer.from(body.accessToken.split(".")[1], "base64url").toString());
    // profile
    const profile = await app.inject({
      method: "GET",
      url: "/api/v1/profile",
      headers: { Authorization: `Bearer ${body.accessToken}` },
    });
    const pbody = JSON.parse(profile.body);
    const membership = await app.inject({
      method: "GET",
      url: "/api/v1/membership",
      headers: { Authorization: `Bearer ${body.accessToken}` },
    });
    const mbody = JSON.parse(membership.body);

    // 新申請用戶:trial 7 天 → JWT/profile/membership 都應是 basic + active
    expect(payload.tier).toBe("basic");
    expect(pbody.membershipTier).toBe("basic");
    expect(mbody.tier).toBe("basic");
    expect(mbody.status).toBe("active");
    expect(mbody.expiresAt).toBeTruthy();
  });

  it("should allow login immediately after application (default whitelist)", async () => {
    // 新流程:申請後立即可登入(status=approved by default)
    // 平台保留後續管理權(suspended / banned)
    const email = "app-immediate@example.com";
    createdEmails.push(email);

    await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email, password: "TestPass123!", name: "立即可用" },
    });

    // 立即登入 — 應該成功(不用等審核)
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email, password: "TestPass123!" },
    });

    expect(loginRes.statusCode).toBe(200);
    const body = JSON.parse(loginRes.body);
    expect(body.accessToken).toBeTruthy();
  });

  // ─── Email 白名單(測試階段控管) ───
  it("should accept application when whitelist is empty (default open)", async () => {
    delete process.env.APPROVED_EMAILS;
    const email = "app-open@example.com";
    createdEmails.push(email);
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email, password: "TestPass123!", name: "Open Mode" },
    });
    expect(response.statusCode).toBe(201);
  });

  it("should accept application when email is in whitelist", async () => {
    process.env.APPROVED_EMAILS = "allowed@example.com,app-whitelist@example.com";
    const email = "app-whitelist@example.com";
    createdEmails.push(email);
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email, password: "TestPass123!", name: "Whitelist OK" },
    });
    expect(response.statusCode).toBe(201);
    delete process.env.APPROVED_EMAILS;
  });

  it("should reject application when email not in whitelist (403)", async () => {
    process.env.APPROVED_EMAILS = "allowed@example.com";
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email: "not-allowed@example.com", password: "TestPass123!", name: "Should Fail" },
    });
    expect(response.statusCode).toBe(403);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("FORBIDDEN");
    delete process.env.APPROVED_EMAILS;
  });

  it("should handle whitespace and case in whitelist", async () => {
    process.env.APPROVED_EMAILS = " ALLOWED2@EXAMPLE.COM , other@example.com ";
    const email = "allowed2@example.com";
    createdEmails.push(email);
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/applications",
      payload: { email, password: "TestPass123!", name: "Case Test" },
    });
    expect(response.statusCode).toBe(201);
    delete process.env.APPROVED_EMAILS;
  });

  it("should reject admin applications list without auth", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/admin/applications",
    });

    expect(response.statusCode).toBe(401);
  });
});
