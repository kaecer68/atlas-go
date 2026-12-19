import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { oauthService } from "../services/oauth.service";
import { Errors, zodValidationError } from "../utils/errors";
import { authenticate } from "../middleware/authenticate";
import { userService } from "../services/user.service";

const authorizeQuerySchema = z.object({
  client_id: z.string().min(1, "請提供 client_id"),
  redirect_uri: z.string().url("redirect_uri 格式無效"),
  scope: z.string().optional(),
  state: z.string().optional(),
  response_type: z.literal("code"),
  // PKCE(RFC 7636,審計 P2-3)
  code_challenge: z.string().min(43).max(128).optional(),
  code_challenge_method: z.enum(["S256", "plain"]).default("S256").optional(),
});

const tokenBodySchema = z.object({
  grant_type: z.literal("authorization_code"),
  code: z.string().min(1, "請提供 code"),
  client_id: z.string().min(1, "請提供 client_id"),
  client_secret: z.string().min(1, "請提供 client_secret"),
  redirect_uri: z.string().url("redirect_uri 格式無效"),
  code_verifier: z.string().min(43).max(128).optional(),
});

export default async function oauthRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  fastify.get("/authorize", async (request, reply) => {
    const result = authorizeQuerySchema.safeParse(request.query);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const { client_id, redirect_uri, scope, state, response_type, code_challenge, code_challenge_method } = result.data;

    await oauthService.validateAuthorizeRequest({
      clientId: client_id,
      redirectUri: redirect_uri,
      scope,
      responseType: response_type,
    });

    // 審計 S1-3:登入態可能來自 (a) authenticate preHandler 設的 user,
    // 或 (b) login 頁回跳帶的 ?token=(本服務無 session cookie,前端以 Bearer token 傳遞)
    let userId = (request as any).user?.userId;
    if (!userId) {
      const token = (request.query as { token?: string }).token;
      if (token) {
        try {
          const payload = await userService.verifyAccessToken(token);
          userId = payload.userId;
        } catch {
          // token 無效 → 導去登入
        }
      }
    }
    if (!userId) {
      // 修復:原本導向不存在的 /auth/login(404)→ 改導 /login(存在)並保留回跳
      // 審查回饋(PR #24):剔除回跳 URL 裡的舊 token 參數,避免登入後重複 token
      // 參數(?token=OLD&token=NEW → array → 驗證失敗 → 死流程/迴圈)
      const cleanUrl = new URL(request.url, `${request.protocol}://${request.host}`);
      cleanUrl.searchParams.delete("token");
      reply.redirect(`/login?redirect=${encodeURIComponent(cleanUrl.pathname + cleanUrl.search)}`);
      return;
    }

    const code = await oauthService.createAuthorizationCode({
      clientId: client_id,
      userId,
      redirectUri: redirect_uri,
      scopes: scope ? scope.split(" ").filter(Boolean) : ["openid"],
      codeChallenge: code_challenge,
      codeChallengeMethod: code_challenge_method,
    });

    const redirectUrl = new URL(redirect_uri);
    redirectUrl.searchParams.set("code", code);
    if (state) {
      redirectUrl.searchParams.set("state", state);
    }

    reply.redirect(redirectUrl.toString());
  });

  fastify.post("/token", async (request) => {
    const result = tokenBodySchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const { code, client_id, client_secret, redirect_uri, code_verifier } = result.data;

    return oauthService.exchangeCodeForToken({
      code,
      clientId: client_id,
      clientSecret: client_secret,
      redirectUri: redirect_uri,
      codeVerifier: code_verifier,
    });
  });

  fastify.get("/userinfo", { preHandler: [authenticate] }, async (request) => {
    const authHeader = request.headers.authorization;
    const accessToken = authHeader!.slice(7);
    return oauthService.getUserInfo(accessToken);
  });

  fastify.post("/revoke", async (request) => {
    const body = request.body as { token?: string };
    const token = body.token;
    if (!token) {
      throw Errors.validation("請提供要撤回的 token", "token");
    }

    await oauthService.revokeToken(token);
    return { message: "Token 已撤回" };
  });
}
