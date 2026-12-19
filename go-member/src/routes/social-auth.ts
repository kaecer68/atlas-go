import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { socialAuthService } from "../services/social-auth.service";
import { zodValidationError } from "../utils/errors";

const googleAuthSchema = z.object({
  code: z.string().min(1, "請提供 Google 授權碼"),
  redirectUri: z.string().url("redirect_uri 格式無效"),
});

const lineAuthSchema = z.object({
  code: z.string().min(1, "請提供 LINE 授權碼"),
  redirectUri: z.string().url("redirect_uri 格式無效"),
});

// 審計 Sprint 3:refresh token httpOnly cookie(與 auth.ts 同設定)
const REFRESH_COOKIE = "go_member_refresh";
function setRefreshCookie(reply: any, token: string): void {
  reply.setCookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 24 * 60 * 60,
  });
}

export default async function socialAuthRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  fastify.post("/google", async (request, reply) => {
    const result = googleAuthSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const { code, redirectUri } = result.data;
    const ipAddress = request.ip;
    const userAgent = request.headers["user-agent"];

    const res = await socialAuthService.googleAuth(code, redirectUri, ipAddress, userAgent);
    if (res.refreshToken) setRefreshCookie(reply, res.refreshToken);
    return { ...res, refreshToken: undefined };
  });

  fastify.post("/line", async (request, reply) => {
    const result = lineAuthSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const { code, redirectUri } = result.data;
    const ipAddress = request.ip;
    const userAgent = request.headers["user-agent"];

    const res = await socialAuthService.lineAuth(code, redirectUri, ipAddress, userAgent);
    if (res.refreshToken) setRefreshCookie(reply, res.refreshToken);
    return { ...res, refreshToken: undefined };
  });

  fastify.get("/providers", async () => {
    // 與 oauth-login.service 同標準:"your-..." placeholder 視為未設定
    const configured = (v?: string) => !!v && !v.startsWith("your-");
    return {
      google: {
        enabled: configured(process.env.GOOGLE_CLIENT_ID),
        authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        scope: "openid email profile",
      },
      line: {
        enabled: configured(process.env.LINE_CLIENT_ID),
        authorizationEndpoint: "https://access.line.me/oauth2/v2.1/authorize",
        scope: "openid profile",
      },
    };
  });
}
