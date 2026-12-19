import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { buildApp } from "../../src/app.ts";
import type { FastifyInstance } from "fastify";

let app: FastifyInstance;

describe("Health Endpoint", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it("should return health status", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/health",
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.status).toBe("ok");
    expect(body.service).toBe("go-member");
    expect(body.version).toBe("v1.0.0");
  });
});

describe("Auth Endpoints", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it("should reject invalid email", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: {
        email: "invalid-email",
        password: "password123",
      },
    });

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("should reject weak password", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/auth/register",
      payload: {
        email: "test2@example.com",
        password: "123",
      },
    });

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("register 純字母/純數字密碼被拒(審計 S1-7)", async () => {
    for (const pw of ["aaaaaaaa", "12345678"]) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/register",
        payload: { email: `pw-${pw[0]}${Date.now()}@example.com`, password: pw },
      });
      expect(res.statusCode).toBe(400);
    }
  });
});

describe("OAuth Endpoints", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it("should return OIDC configuration", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/.well-known/openid-configuration",
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.issuer).toBeDefined();
    expect(body.authorization_endpoint).toBeDefined();
    expect(body.token_endpoint).toBeDefined();
  });
});

describe("Protected Endpoints", () => {
  beforeAll(async () => {
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it("should reject profile GET without auth", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/profile",
    });

    expect(response.statusCode).toBe(401);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  it("should reject profile PATCH without auth", async () => {
    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/profile",
      payload: { displayName: "Test" },
    });

    expect(response.statusCode).toBe(401);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  it("should reject membership GET without auth", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/membership",
    });

    expect(response.statusCode).toBe(401);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  it("should reject change-password without auth", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/auth/change-password",
      payload: {
        currentPassword: "oldpass123",
        newPassword: "newpass123",
      },
    });

    expect(response.statusCode).toBe(401);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  it("should reject logout without auth", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      payload: { refreshToken: "some-token" },
    });

    expect(response.statusCode).toBe(401);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("UNAUTHORIZED");
  });

  it("should reject userinfo without auth", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/oauth/userinfo",
    });

    expect(response.statusCode).toBe(401);
    const body = JSON.parse(response.body);
    expect(body.error.code).toBe("UNAUTHORIZED");
  });
});
