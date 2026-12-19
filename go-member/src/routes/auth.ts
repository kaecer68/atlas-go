import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { userService } from "../services/user.service";
import { env } from "../config/index";
import { Errors, zodValidationError } from "../utils/errors";
import { authenticate } from "../middleware/authenticate";
import { loginRateLimit, makeEmailRateLimit, makeIpRateLimit } from "../middleware/rate-limit";
import { sessionRepository } from "../repositories/session.repository";
import { userRepository } from "../repositories/user.repository";
import { hashToken, createAccessToken } from "../utils/crypto";
import { resolveAccessTokenPayload } from "../services/user.service";

const registerSchema = z.object({
  email: z.string().email("電子郵件格式無效"),
  // 審計 S1-7:與 applications/apply.js 一致的密碼政策(8 碼 + 字母 + 數字)
  password: z
    .string()
    .min(8, "密碼長度至少 8 個字元")
    .regex(/[a-zA-Z]/, "密碼需包含英文字母")
    .regex(/[0-9]/, "密碼需包含數字"),
});

const loginSchema = z.object({
  email: z.string().email("電子郵件格式無效"),
  password: z.string().min(1, "請輸入密碼"),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "請輸入目前密碼"),
  // 審計 S1-7:與 register/applications 一致(8 碼 + 字母 + 數字)
  newPassword: z
    .string()
    .min(8, "新密碼長度至少 8 個字元")
    .regex(/[a-zA-Z]/, "新密碼需包含英文字母")
    .regex(/[0-9]/, "新密碼需包含數字"),
});

// 審計 Sprint 3:refresh token 改 httpOnly cookie(JS 讀不到,防 XSS 竊取)
export const REFRESH_COOKIE = "go_member_refresh";
const REFRESH_COOKIE_MAX_AGE = 24 * 60 * 60; // 24h

function setRefreshCookie(reply: any, token: string): void {
  reply.setCookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: REFRESH_COOKIE_MAX_AGE,
  });
}

function clearRefreshCookie(reply: any): void {
  reply.clearCookie(REFRESH_COOKIE, { path: "/" });
}

export default async function authRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  fastify.post("/register", { preHandler: [makeEmailRateLimit("register", 10, 3600)] }, async (request, reply) => {
    const result = registerSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const { email, password } = result.data;
    const response = await userService.register(email, password);
    reply.status(201);
    return response;
  });

  fastify.post("/verify-email", async (request) => {
    const body = request.body as { token?: string };
    const token = body.token;
    if (!token) {
      throw Errors.validation("請提供驗證 token", "token");
    }

    return userService.verifyEmail(token);
  });

  fastify.post("/forgot-password", { preHandler: [makeEmailRateLimit("forgot", 5, 60)] }, async (request) => {
    const body = request.body as { email?: string };
    const email = body.email;
    if (!email) {
      throw Errors.validation("請提供電子郵件", "email");
    }

    return userService.forgotPassword(email);
  });

  fastify.post("/reset-password", async (request) => {
    const body = request.body as { token?: string; newPassword?: string };
    const { token, newPassword } = body;
    if (!token) {
      throw Errors.validation("請提供重置 token", "token");
    }
    if (!newPassword || newPassword.length < 8) {
      throw Errors.validation("新密碼長度至少 8 個字元", "newPassword");
    }
    if (!/[a-zA-Z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
      throw Errors.validation("新密碼需包含字母與數字", "newPassword");
    }

    return userService.resetPassword(token, newPassword);
  });

  fastify.post("/login", { preHandler: [loginRateLimit, makeIpRateLimit("login", 30, 60)] }, async (request, reply) => {
    const result = loginSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const { email, password } = result.data;
    const ipAddress = request.ip;
    const userAgent = request.headers["user-agent"];

    const res = await userService.login(email, password, ipAddress, userAgent);
    // 審計 Sprint 3:refresh token 放 httpOnly cookie(不回 body,JS 讀不到)
    setRefreshCookie(reply, res.refreshToken);
    return { accessToken: res.accessToken, expiresIn: res.expiresIn, tokenType: res.tokenType };
  });

  fastify.post("/refresh", async (request, reply) => {
    // 審計 Sprint 3:優先讀 httpOnly cookie;body 相容(測試/第三方 client)
    const cookieToken = (request as any).cookies?.[REFRESH_COOKIE];
    const bodyToken = (request.body as { refreshToken?: string })?.refreshToken;
    const refreshToken = cookieToken || bodyToken;
    if (!refreshToken) {
      throw Errors.validation("請提供 refresh token", "refreshToken");
    }

    const res = await userService.refreshToken(refreshToken, request.headers["user-agent"], request.ip);
    setRefreshCookie(reply, res.refreshToken);
    return { accessToken: res.accessToken, expiresIn: res.expiresIn, tokenType: res.tokenType };
  });

  // ─── 2026-09-08 靜默 SSO(Track C):atlas.goluck.uk 跨 origin 偵測會員登入狀態 ───
  // 場景:會員在 member 登入後直接造訪 atlas.goluck.uk(/client/home),
  // atlas 前端用 credentials:'include' 呼叫這兩個端點偵測/取 token。
  // cookie 是 member.goluck.uk 的 host-only refresh cookie;fetch 到 member
  // 網域時 same-site(subdomain)一定帶上,不需改 cookie Domain。
  // CORS 白名單由 app.ts 的 ALLOWED_ORIGINS 控制(production 需含 atlas origin)。

  // 1) 登入狀態探測:無 rotation、不回 token,只回 loggedIn/email
  fastify.get("/session", async (request) => {
    const cookieToken = (request as any).cookies?.[REFRESH_COOKIE];
    const result = { loggedIn: false, email: null as string | null };
    if (!cookieToken) return result;

    const session = await sessionRepository.findByRefreshTokenHash(hashToken(cookieToken));
    if (!session) return result;
    const user = await userRepository.findById(session.userId);
    if (!user || user.deletedAt || user.banned) return result;

    result.loggedIn = true;
    result.email = user.email;
    return result;
  });

  // 2) 簽發短期 access token 給 atlas /api/auth/sso 交換(JWKS 驗證)。
  //    不 rotate refresh(每次頁面載入都會呼叫,rotate 會造成無謂的 session 重寫)。
  fastify.post("/sso-token", async (request) => {
    const cookieToken = (request as any).cookies?.[REFRESH_COOKIE];
    if (!cookieToken) {
      throw Errors.invalidToken();
    }
    const session = await sessionRepository.findByRefreshTokenHash(hashToken(cookieToken));
    if (!session) {
      throw Errors.invalidToken();
    }
    const user = await userRepository.findById(session.userId);
    if (!user || user.deletedAt || user.banned || user.status !== "approved" || !user.emailVerified) {
      throw Errors.forbidden();
    }
    const accessToken = await createAccessToken(resolveAccessTokenPayload(user));
    return { accessToken, expiresIn: 900, tokenType: "Bearer", email: user.email };
  });

  fastify.post("/logout", { preHandler: [authenticate] }, async (request, reply) => {
    const cookieToken = (request as any).cookies?.[REFRESH_COOKIE];
    const bodyToken = (request.body as { refreshToken?: string })?.refreshToken;
    const refreshToken = cookieToken || bodyToken;
    clearRefreshCookie(reply);
    if (!refreshToken) {
      return { message: "登出成功" };
    }
    return userService.logout(refreshToken);
  });

  fastify.post("/change-password", { preHandler: [authenticate] }, async (request) => {
    const userId = (request as any).user?.userId;

    const result = changePasswordSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const { currentPassword, newPassword } = result.data;
    return userService.changePassword(userId, currentPassword, newPassword);
  });
}
