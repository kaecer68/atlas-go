import { describe, it, expect } from "vitest";
import { hashPassword, verifyPassword, generateToken, hashToken, createAccessToken, createRefreshToken, verifyAccessToken, verifyRefreshToken } from "../../src/utils/crypto";

describe("crypto utils", () => {
  describe("hashPassword", () => {
    it("should hash password successfully", async () => {
      const hash = await hashPassword("password123");
      expect(hash).toBeDefined();
      expect(hash.length).toBeGreaterThan(0);
    });
  });

  describe("verifyPassword", () => {
    it("should verify correct password", async () => {
      const hash = await hashPassword("password123");
      const isValid = await verifyPassword(hash, "password123");
      expect(isValid).toBe(true);
    });

    it("should reject incorrect password", async () => {
      const hash = await hashPassword("password123");
      const isValid = await verifyPassword(hash, "wrongpassword");
      expect(isValid).toBe(false);
    });
  });

  describe("generateToken", () => {
    it("should generate UUID token", () => {
      const token = generateToken();
      expect(token).toBeDefined();
      expect(token.length).toBe(36);
    });
  });

  describe("hashToken", () => {
    it("should hash token", () => {
      const hash = hashToken("test-token");
      expect(hash).toBeDefined();
      expect(hash.length).toBe(64);
    });
  });

  describe("createAccessToken and verifyToken", () => {
    it("should create and verify access token", async () => {
      const token = await createAccessToken({ sub: "user-id", email: "test@example.com" });
      expect(token).toBeDefined();

      const payload = await verifyAccessToken(token);
      expect(payload.sub).toBe("user-id");
      expect(payload.email).toBe("test@example.com");
    });

    it("refresh token 不能當 access token 使用(審計 S1-2 typ claim)", async () => {
      const refresh = await createRefreshToken({ sub: "user-123" });
      await expect(verifyAccessToken(refresh)).rejects.toThrow();

      // 反過來:access token 也不能當 refresh 用
      const access = await createAccessToken({ sub: "user-123", email: "a@b.com" });
      await expect(verifyRefreshToken(access)).rejects.toThrow();
    });

    it("HS256 簽署的 token 必須被拒絕(移除 legacy fallback,審計 PR-3)", async () => {
      // 用公開已知的 JWT_SECRET 以 HS256 簽一個假 access token
      const { SignJWT } = await import("jose");
      const secret = new TextEncoder().encode(process.env.JWT_SECRET || "test-secret-key-min-32-characters-long");
      const forged = await new SignJWT({ sub: "forged-user", email: "forged@example.com" })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(secret);

      await expect(verifyAccessToken(forged)).rejects.toThrow();
    });
  });
});
