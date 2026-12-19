import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import * as crypto from "crypto";
import { db } from "../db/index";
import { sessions } from "../db/schema";
import { oauthLoginService } from "../services/oauth-login.service";
import { Errors, zodValidationError } from "../utils/errors";
import { sanitizeRedirect } from "../utils/redirect";

// 審計 Sprint 3:refresh token httpOnly cookie(與 auth.ts 同設定)
const REFRESH_COOKIE = "go_member_refresh";

const mockCallbackQuerySchema = z.object({
  email: z.string().email("email 格式無效"),
  name: z.string().optional(),
  redirect: z.string().optional(),
  provider: z.enum(["google", "line"]).optional(),
});

function buildMockFormHtml(provider: string, redirect?: string): string {
  const redirectField = redirect
    ? '<input type="hidden" name="redirect" value="' + redirect.replace(/"/g, "&quot;") + '">'
    : "";
  return [
    "<!DOCTYPE html>",
    '<html lang="zh-Hant">',
    "<head>",
    '  <meta charset="utf-8">',
    "  <title>Dev Mock OAuth</title>",
    '  <link rel="stylesheet" href="/public/styles.css">',
    "</head>",
    "<body class=\"min-h-screen flex flex-col\">",
    '  <main class="flex-1 flex items-center justify-center px-4 py-12 w-full">',
    '    <div class="glass-panel p-8 max-w-md w-full">',
    '      <h1 class="text-2xl font-bold mb-2">Dev Mock OAuth 登入</h1>',
    '      <p class="text-muted-foreground text-sm mb-6">dev 模式模擬 OAuth flow,直接用 email 登入,無需真的 client。</p>',
    '      <form method="GET" action="/api/v1/auth/oauth/mock-' + provider + '/callback">',
    '        <label class="block mb-2 text-sm font-medium">Email</label>',
    '        <input type="email" name="email" value="" required autofocus class="input-base mb-4" placeholder="dev-user@example.com">',
    '        <label class="block mb-2 text-sm font-medium">顯示名稱(選填)</label>',
    '        <input type="text" name="name" class="input-base mb-6" placeholder="Dev User">',
    '        <input type="hidden" name="provider" value="' + provider + '">',
    "        " + redirectField,
    '        <button type="submit" class="btn-gold w-full rounded-xl px-5 py-3.5">Mock 登入</button>',
    "      </form>",
    "    </div>",
    "  </main>",
    "</body>",
    "</html>",
  ].join("\n");
}

export default async function oauthLoginRoutes(
  fastify: FastifyInstance,
  _opts: FastifyPluginOptions
) {
  // GET /api/v1/auth/oauth/:provider — 開始 OAuth flow
  fastify.get("/:provider", async (request, reply) => {
    const { provider } = request.params as { provider: string };
    if (provider !== "google" && provider !== "line") {
      throw Errors.validation("不支援的 OAuth provider");
    }

    const { redirect } = (request.query as { redirect?: string }) || {};

    const baseUrl = process.env.OAUTH_BASE_URL || "http://" + (request.headers.host || "localhost:8093");
    const { url, configured } = oauthLoginService.buildAuthorizeUrl(
      provider as "google" | "line",
      baseUrl,
      redirect
    );

    if (!configured) {
      if (oauthLoginService.isDevMockEnabled()) {
        // 沒設 client id → 自動跳到 mock form
        const mockUrl = "/api/v1/auth/oauth/mock-" + provider + (redirect ? "?redirect=" + encodeURIComponent(redirect) : "");
        reply.redirect(mockUrl);
        return;
      }
      throw Errors.validation(
        provider + " OAuth 尚未設定(GOOGLE_CLIENT_ID / LINE_CLIENT_ID 環境變數)"
      );
    }

    reply.redirect(url);
  });

  // GET /api/v1/auth/oauth/:provider/callback — OAuth provider redirect 到這裡
  fastify.get("/:provider/callback", async (request, reply) => {
    const { provider } = request.params as { provider: string };
    const { code, state } = request.query as { code?: string; state?: string };

    if (!code || !state) {
      throw Errors.validation("缺少 code 或 state 參數");
    }

    if (provider !== "google" && provider !== "line") {
      throw Errors.validation("不支援的 OAuth provider");
    }

    const baseUrl = process.env.OAUTH_BASE_URL || "http://" + (request.headers.host || "localhost:8093");
    const result = await oauthLoginService.handleCallback(
      provider as "google" | "line",
      code,
      state,
      baseUrl
    );

    // 建立 session
    const refreshTokenHash = crypto
      .createHash("sha256")
      .update(result.tokens.refreshToken)
      .digest("hex");
    // 審計 Sprint 3:session TTL 與 refresh cookie 一致(24h)
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await db.insert(sessions).values({
      userId: result.user.id,
      refreshTokenHash,
      userAgent: request.headers["user-agent"] || null,
      ipAddress: request.ip,
      expiresAt,
    });

    // 審計 Sprint 3:refresh token 放 httpOnly cookie(OAuth 登入後 /refresh 可用)
    reply.setCookie(REFRESH_COOKIE, result.tokens.refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      maxAge: 24 * 60 * 60,
    });
    // 安全:redirect 再過一次白名單(防禦縱深);無效/無 redirect → 回 apply-success(顯示 token 的落地頁)
    const safeRedirect = sanitizeRedirect(result.redirectAfter);
    reply.redirect(buildTokenRedirectUrl(safeRedirect || "/apply-success", result.tokens.accessToken, result.isNewUser));
  });

  // ─── Dev Mock Endpoints(只在 dev mode 啟用) ─ ─
  fastify.get("/mock-:provider", async (request, reply) => {
    if (!oauthLoginService.isDevMockEnabled()) {
      throw Errors.forbidden();
    }

    const { provider } = request.params as { provider: string };
    const { redirect } = (request.query as { redirect?: string }) || {};

    reply.type("text/html").send(buildMockFormHtml(provider, redirect));
  });

  fastify.get("/mock-:provider/callback", async (request, reply) => {
    if (!oauthLoginService.isDevMockEnabled()) {
      throw Errors.forbidden();
    }

    const { provider: providerParam } = request.params as { provider: string };
    const query = mockCallbackQuerySchema.safeParse(request.query);
    if (!query.success) {
      throw zodValidationError(query.error);
    }

    const finalProvider = query.data.provider || (providerParam as "google" | "line");
    const result = await oauthLoginService.handleDevMockCallback(
      finalProvider,
      query.data.email,
      query.data.name,
      query.data.redirect
    );

    const refreshTokenHash = crypto
      .createHash("sha256")
      .update(result.tokens.refreshToken)
      .digest("hex");
    // 審計 Sprint 3:session TTL 與 refresh cookie 一致(24h)
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await db.insert(sessions).values({
      userId: result.user.id,
      refreshTokenHash,
      userAgent: request.headers["user-agent"] || null,
      ipAddress: request.ip,
      expiresAt,
    });

    reply.setCookie(REFRESH_COOKIE, result.tokens.refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: "/",
      maxAge: 24 * 60 * 60,
    });
    const safeRedirect = sanitizeRedirect(result.redirectAfter);
    reply.redirect(buildTokenRedirectUrl(safeRedirect || "/apply-success", result.tokens.accessToken, result.isNewUser));
  });
}

/**
 * 把 token 參數正確拼到 redirect 目標(審查 15-2):
 * 目標已帶 query(?a=1)時用 & 而非 ?,避免 token 被併入既有參數。
 * sanitizeRedirect 已保證目標不含 hash,token 不會掉進 fragment。
 */
function buildTokenRedirectUrl(target: string, accessToken: string, isNewUser: boolean): string {
  const sep = target.includes("?") ? "&" : "?";
  return target + sep + "token=" + encodeURIComponent(accessToken) + "&new=" + (isNewUser ? "true" : "false");
}
