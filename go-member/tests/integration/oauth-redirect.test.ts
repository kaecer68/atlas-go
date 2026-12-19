import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { buildApp } from "../../src/app.ts";
import { db } from "../../src/db/index";
import { users } from "../../src/db/schema";
import { inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

// OAuth 回跳 open redirect 防護(E2E 層):
//   ?redirect=https://evil.com → 302 回 apply-success(白名單外一律 fallback)
//   同源/atlas 網域 → 正常回跳
let app: FastifyInstance;
const createdEmails: string[] = [];

async function mockCallback(redirect: string) {
  const email = `redir-${Date.now()}-${Math.floor(Math.random() * 1e6)}@test.local`;
  createdEmails.push(email);
  const qs = redirect ? `&redirect=${encodeURIComponent(redirect)}` : "";
  return app.inject({
    method: "GET",
    url: `/api/v1/auth/oauth/mock-google/callback?email=${email}&name=Redir${qs}`,
  });
}

describe("OAuth redirect 白名單(open redirect 防護)", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  it("redirect=https://evil.com → 302 回 /apply-success(不送到 evil.com)", async () => {
    const res = await mockCallback("https://evil.com");
    expect(res.statusCode).toBe(302);
    const loc = res.headers.location as string;
    expect(loc.startsWith("/apply-success?token=")).toBe(true);
    expect(loc).not.toContain("evil.com");
  });

  it("redirect=//evil.com(協定相對)→ fallback /apply-success", async () => {
    const res = await mockCallback("//evil.com");
    expect(res.statusCode).toBe(302);
    expect((res.headers.location as string).startsWith("/apply-success?token=")).toBe(true);
  });

  it("redirect=/apply → 正常回跳 /apply?token=...", async () => {
    const res = await mockCallback("/apply");
    expect(res.statusCode).toBe(302);
    const loc = res.headers.location as string;
    expect(loc.startsWith("/apply?token=")).toBe(true);
  });

  it("redirect=https://atlas.goluck.uk/client/home → 回跳(SSO handoff)", async () => {
    const res = await mockCallback("https://atlas.goluck.uk/client/home");
    expect(res.statusCode).toBe(302);
    const loc = res.headers.location as string;
    expect(loc.startsWith("https://atlas.goluck.uk/client/home?token=")).toBe(true);
  });

  it("redirect 含反斜線 → fallback /apply-success", async () => {
    const res = await mockCallback("/\\evil.com");
    expect(res.statusCode).toBe(302);
    expect((res.headers.location as string).startsWith("/apply-success?token=")).toBe(true);
  });

  it("redirect 點段穿越(/..//evil.com)→ fallback(審查 Critical 15-1)", async () => {
    const res = await mockCallback("/..//evil.com");
    expect(res.statusCode).toBe(302);
    const loc = res.headers.location as string;
    expect(loc.startsWith("/apply-success?token=")).toBe(true);
    expect(loc).not.toContain("evil.com");
  });

  it("redirect 編碼穿越(/%2e%2e//evil.com)→ fallback", async () => {
    const res = await mockCallback("/%2e%2e//evil.com");
    expect(res.statusCode).toBe(302);
    const loc = res.headers.location as string;
    expect(loc.startsWith("/apply-success?token=")).toBe(true);
    expect(loc).not.toContain("evil.com");
  });

  it("redirect 已帶 query(?a=1)→ token 用 & 拼接(審查 15-2)", async () => {
    const res = await mockCallback("/apply?x=1");
    expect(res.statusCode).toBe(302);
    const loc = res.headers.location as string;
    expect(loc.startsWith("/apply?x=1&token=")).toBe(true);
  });

  it("無 redirect → fallback /apply-success(修復原本 404 的 /login-success)", async () => {
    const res = await mockCallback("");
    expect(res.statusCode).toBe(302);
    expect((res.headers.location as string).startsWith("/apply-success?token=")).toBe(true);
  });
});
