// zod safeParse 錯誤 → AppError(審計 S1-11):缺欄位的「Required」改為中文「此欄位為必填」
export function zodValidationError(err: {
  errors: Array<{ message: string; path: (string | number)[] }>;
}): AppError {
  const e = err.errors[0];
  return Errors.validation(e.message === "Required" ? "此欄位為必填" : e.message, e.path.join("."));
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly field?: string;

  constructor(statusCode: number, code: string, message: string, field?: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.field = field;
    this.name = "AppError";
    Error.captureStackTrace(this, this.constructor);
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.field ? { field: this.field } : {}),
      },
    };
  }
}

export const Errors = {
  validation: (message: string, field?: string) =>
    new AppError(400, "VALIDATION_ERROR", message, field),

  invalidCredentials: () =>
    new AppError(401, "INVALID_CREDENTIALS", "帳號或密碼錯誤"),

  emailNotVerified: () =>
    new AppError(401, "EMAIL_NOT_VERIFIED", "電子郵件未驗證"),

  accountLocked: (minutes: number) =>
    new AppError(403, "ACCOUNT_LOCKED", `帳戶已被鎖定，請 ${minutes} 分鐘後再試`),

  notFound: (message: string, field?: string) =>
    new AppError(404, "NOT_FOUND", message, field),

  userNotFound: () =>
    new AppError(404, "USER_NOT_FOUND", "用戶不存在"),

  emailAlreadyExists: () =>
    new AppError(409, "EMAIL_ALREADY_EXISTS", "電子郵件已被使用"),

  rateLimitExceeded: () =>
    new AppError(429, "RATE_LIMIT_EXCEEDED", "請求過於頻繁，請稍後再試"),

  unauthorized: () =>
    new AppError(401, "UNAUTHORIZED", "未授權，請先登入"),

  forbidden: () =>
    new AppError(403, "FORBIDDEN", "無權限執行此操作"),

  internal: (message = "伺服器內部錯誤") =>
    new AppError(500, "INTERNAL_ERROR", message),

  invalidToken: () =>
    new AppError(401, "INVALID_TOKEN", "無效的 Token"),

  invalidClient: () =>
    new AppError(401, "INVALID_CLIENT", "無效的 OAuth Client"),

  invalidGrant: () =>
    new AppError(400, "INVALID_GRANT", "無效的授權碼"),

  invalidRedirectUri: () =>
    new AppError(400, "INVALID_REDIRECT_URI", "無效的重新導向 URI"),
} as const;
