import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users } from "../../src/db/schema";
import { inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

// 開發後門旗標閘門測試(PR-1 審計修復):
//   ENABLE_DEV_MOCKS 未設/非 true → mock OAuth 與 mock-complete 一律失效(fail closed)
//   旗標開啟時,mock-complete 只能完成「自己名下」的訂單
// vitest.config.ts 預設 ENABLE_DEV_MOCKS=true(既有測試依賴 mock);本檔用 try/finally 動態切換驗證閘門。

let app: FastifyInstance;
const createdEmails: string[] = [];

async function registerAndLogin(email: string): Promise<{ token: string; userId: string }> {
  const reg = await app.inject({
    method: "POST",
    url: "/api/v1/applications",
    payload: { email, password: "TestPass123!", name: "Mock Gate" },
  });
  expect(reg.statusCode).toBe(201);
  const regBody = JSON.parse(reg.body);
  createdEmails.push(email);
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { email, password: "TestPass123!" },
  });
  expect(login.statusCode).toBe(200);
  const loginBody = JSON.parse(login.body);
  return { token: loginBody.accessToken, userId: regBody.id };
}

function withMockFlag(value: string | undefined, fn: () => Promise<void>) {
  return async () => {
    const prev = process.env.ENABLE_DEV_MOCKS;
    try {
      if (value === undefined) delete process.env.ENABLE_DEV_MOCKS;
      else process.env.ENABLE_DEV_MOCKS = value;
      await fn();
    } finally {
      if (prev === undefined) delete process.env.ENABLE_DEV_MOCKS;
      else process.env.ENABLE_DEV_MOCKS = prev;
    }
  };
}

describe("Dev mock gate (ENABLE_DEV_MOCKS)", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  it("mock-complete 失效:旗標未設時回 404(視同端點不存在)", withMockFlag(undefined, async () => {
    const { token } = await registerAndLogin("gate-off@test.local");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/payments/mock-complete",
      headers: { Authorization: `Bearer ${token}` },
      payload: { merchantOrderNo: "whatever" },
    });
    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe("USER_NOT_FOUND");
  }));

  it("mock-complete 失效:旗標為 false 時回 404", withMockFlag("false", async () => {
    const { token } = await registerAndLogin("gate-false@test.local");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/payments/mock-complete",
      headers: { Authorization: `Bearer ${token}` },
      payload: { merchantOrderNo: "whatever" },
    });
    expect(res.statusCode).toBe(404);
  }));

  it("mock OAuth 失效:旗標為 false 時 mock-google 回 403", withMockFlag("false", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/auth/oauth/mock-google?email=gate-oauth@test.local",
    });
    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe("FORBIDDEN");
  }));

  it("mock-complete 開啟時不能完成他人訂單(403)", withMockFlag("true", async () => {
    const owner = await registerAndLogin("gate-owner@test.local");
    const checkout = await app.inject({
      method: "POST",
      url: "/api/v1/payments/checkout",
      headers: { Authorization: `Bearer ${owner.token}` },
      payload: { tier: "basic" },
    });
    expect(checkout.statusCode).toBe(200);
    const orderNo = JSON.parse(checkout.body).merchantOrderNo;

    // 另一用戶持自己 token 想完成 owner 的訂單 → 403
    const attacker = await registerAndLogin("gate-attacker@test.local");
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/payments/mock-complete",
      headers: { Authorization: `Bearer ${attacker.token}` },
      payload: { merchantOrderNo: orderNo },
    });
    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe("FORBIDDEN");

    // 訂單仍為 pending
    const { orders } = await import("../../src/db/schema");
    const { eq } = await import("drizzle-orm");
    const order = await db.select().from(orders).where(eq(orders.merchantOrderNo, orderNo)).limit(1);
    expect(order[0].status).toBe("pending");
  }));

  it("mock-complete 開啟時能完成自己訂單(200)", withMockFlag("true", async () => {
    const owner = await registerAndLogin("gate-self@test.local");
    const checkout = await app.inject({
      method: "POST",
      url: "/api/v1/payments/checkout",
      headers: { Authorization: `Bearer ${owner.token}` },
      payload: { tier: "basic" },
    });
    const orderNo = JSON.parse(checkout.body).merchantOrderNo;

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/payments/mock-complete",
      headers: { Authorization: `Bearer ${owner.token}` },
      payload: { merchantOrderNo: orderNo },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.order.status).toBe("paid");
  }));
});
