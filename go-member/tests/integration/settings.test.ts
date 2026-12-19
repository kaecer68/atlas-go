import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users, settings } from "../../src/db/schema";
import { eq, inArray } from "drizzle-orm";
import { settingsService, DEFAULT_SETTINGS } from "../../src/services/settings.service";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;
const createdEmails: string[] = [];

async function registerAndLogin(email: string, isAdmin = false): Promise<string> {
  await app.inject({
    method: "POST", url: "/api/v1/applications",
    payload: { email, password: "TestPass123!", name: "Test" },
  });
  createdEmails.push(email);
  if (isAdmin) {
    await db.update(users).set({ role: "admin" }).where(eq(users.email, email));
  }
  const login = await app.inject({
    method: "POST", url: "/api/v1/auth/login",
    payload: { email, password: "TestPass123!" },
  });
  return JSON.parse(login.body).accessToken;
}

describe("A5b: Admin settings (收款與客服設定)", () => {
  beforeAll(async () => {
    app = await buildApp();
    // 清測試殘留(跨 run 的 settings 可能污染)
    await db.delete(settings);
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) await db.delete(users).where(inArray(users.email, createdEmails));
    // 清測試寫入的 settings
    await db.delete(settings).where(inArray(settings.key, ["bank_account", "line_pay_id", "support_email", "yearly_multiplier"]));
  });

  it("default settings: support_email placeholder + yearly_multiplier=10", async () => {
    const all = await settingsService.getAll();
    expect(all.support_email).toBe("support@atlas-go.example.com");
    expect(all.yearly_multiplier).toBe("10");
    expect(DEFAULT_SETTINGS.bank_account).toBe("");
  });

  it("admin can GET settings", async () => {
    const token = await registerAndLogin("set-admin@test.local", true);
    const res = await app.inject({
      method: "GET", url: "/api/v1/admin/settings",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.support_email).toBe("support@atlas-go.example.com");
    expect(body.studio_name).toBeDefined();
  });

  it("admin can PUT settings (bank_account + line_pay_id)", async () => {
    const token = await registerAndLogin("set-admin2@test.local", true);
    const res = await app.inject({
      method: "PUT", url: "/api/v1/admin/settings",
      headers: { Authorization: `Bearer ${token}` },
      payload: { bank_account: "台北銀行 000-1234 王小明", line_pay_id: "atlas-pay-123", support_email: "support@goluck.com" },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.settings.bank_account).toBe("台北銀行 000-1234 王小明");
    expect(body.settings.line_pay_id).toBe("atlas-pay-123");
    expect(body.settings.support_email).toBe("support@goluck.com");
  });

  it("non-admin cannot access settings (401/403)", async () => {
    const token = await registerAndLogin("set-user@test.local");
    const res = await app.inject({
      method: "GET", url: "/api/v1/admin/settings",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect([401, 403]).toContain(res.statusCode);
  });

  it("checkout manual reads bank_account from settings", async () => {
    const token = await registerAndLogin("set-pay@test.local");
    const res = await app.inject({
      method: "POST", url: "/api/v1/payments/checkout",
      headers: { Authorization: `Bearer ${token}` },
      payload: { tier: "basic", paymentMethod: "bank_transfer" },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.mode).toBe("manual");
    // bank_account 已設(上面 PUT),checkout 應讀到
    expect(body.instructions).toContain("台北銀行");
    // 客服資訊
    expect(body.support.email).toBe("support@goluck.com");
  });

  it("yearly amount uses settings multiplier", async () => {
    const token = await registerAndLogin("set-year@test.local");
    // 設 multiplier = 10
    const adminToken = await registerAndLogin("set-admin3@test.local", true);
    await app.inject({
      method: "PUT", url: "/api/v1/admin/settings",
      headers: { Authorization: `Bearer ${adminToken}` },
      payload: { yearly_multiplier: "10" },
    });
    const res = await app.inject({
      method: "POST", url: "/api/v1/payments/checkout",
      headers: { Authorization: `Bearer ${token}` },
      payload: { tier: "pro", cycle: "yearly" },
    });
    const body = JSON.parse(res.body);
    expect(body.amount).toBe(6000); // 600 * 10
  });
});
