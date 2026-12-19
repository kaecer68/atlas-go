import { describe, it, expect } from "vitest";
import { AppError, Errors } from "../../src/utils/errors";

describe("errors", () => {
  describe("AppError", () => {
    it("should create error with correct properties", () => {
      const error = new AppError(400, "VALIDATION_ERROR", "Invalid email", "email");
      expect(error.statusCode).toBe(400);
      expect(error.code).toBe("VALIDATION_ERROR");
      expect(error.message).toBe("Invalid email");
      expect(error.field).toBe("email");
    });

    it("should convert to JSON correctly", () => {
      const error = new AppError(400, "VALIDATION_ERROR", "Invalid email", "email");
      const json = error.toJSON();
      expect(json).toEqual({
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid email",
          field: "email",
        },
      });
    });
  });

  describe("Errors factory", () => {
    it("should create validation error", () => {
      const error = Errors.validation("Invalid input", "field");
      expect(error.statusCode).toBe(400);
      expect(error.code).toBe("VALIDATION_ERROR");
    });

    it("should create invalid credentials error", () => {
      const error = Errors.invalidCredentials();
      expect(error.statusCode).toBe(401);
      expect(error.code).toBe("INVALID_CREDENTIALS");
    });

    it("should create email not verified error", () => {
      const error = Errors.emailNotVerified();
      expect(error.statusCode).toBe(401);
      expect(error.code).toBe("EMAIL_NOT_VERIFIED");
    });

    it("should create account locked error", () => {
      const error = Errors.accountLocked(15);
      expect(error.statusCode).toBe(403);
      expect(error.code).toBe("ACCOUNT_LOCKED");
    });

    it("should create user not found error", () => {
      const error = Errors.userNotFound();
      expect(error.statusCode).toBe(404);
      expect(error.code).toBe("USER_NOT_FOUND");
    });

    it("should create email already exists error", () => {
      const error = Errors.emailAlreadyExists();
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe("EMAIL_ALREADY_EXISTS");
    });

    it("should create rate limit exceeded error", () => {
      const error = Errors.rateLimitExceeded();
      expect(error.statusCode).toBe(429);
      expect(error.code).toBe("RATE_LIMIT_EXCEEDED");
    });

    it("should create internal error", () => {
      const error = Errors.internal();
      expect(error.statusCode).toBe(500);
      expect(error.code).toBe("INTERNAL_ERROR");
    });
  });
});
