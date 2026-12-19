import Fastify from "fastify";
import { REFRESH_COOKIE } from "./routes/auth";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import cookie from "@fastify/cookie";
import { env } from "./config/index";
import { setupRateLimit } from "./middleware/rate-limit";
import authRoutes from "./routes/auth";
import profileRoutes from "./routes/profile";
import oauthRoutes from "./routes/oauth";
import oauthLoginRoutes from "./routes/oauth-login";
import membershipRoutes from "./routes/membership";
import healthRoutes from "./routes/health";
import adminRoutes from "./routes/admin";
import brandRoutes from "./routes/brand";
import socialAuthRoutes from "./routes/social-auth";
import platformsRoutes from "./routes/platforms";
import platformsInternalRoutes from "./routes/platforms-internal";
import quotaRoutes from "./routes/quota";
import roleRoutes from "./routes/roles";
import religionRoutes from "./routes/religions";
import membershipTierRoutes from "./routes/membership-tiers";
import applicationRoutes from "./routes/applications";
import paymentRoutes from "./routes/payments";
import vipRoomInternalRoutes from "./routes/vip-room-internal";
import supportInternalRoutes from "./routes/support-internal";
import adminLogosRoutes from "./routes/admin-logos";
import { adminChannelsRoutes } from "./routes/admin-channels";
import { AppError } from "./utils/errors";
import { resolveLogoUploadDir } from "./utils/uploads";
import { readFileSync } from "fs";
import { resolve } from "path";

export async function buildApp() {
  const app = Fastify({
    // 審計 P2-11:反向代理後取真實 IP(rate limit keyGenerator 依賴 request.ip)
    // 部署在 nginx/cloudflare 之後才設 TRUST_PROXY=true,否則 X-Forwarded-For 可被偽造
    trustProxy: env.TRUST_PROXY === "true" ? 1 : false,
    logger: {
      level: env.NODE_ENV === "production" ? "info" : "debug",
      transport:
        env.NODE_ENV === "development"
          ? {
              target: "pino-pretty",
              options: {
                colorize: true,
              },
            }
          : undefined,
    },
  });

  await app.register(helmet, {
    // 審計 Sprint 3:CSP 改由 onRequest hook 動態設定(帶 per-request nonce)
    contentSecurityPolicy: false,
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
  });

  // ── CSP nonce(審計 Sprint 3)──────────────────────────────────
  // 每個請求產生隨機 nonce,注入 <script nonce="...">;CSP 只允許帶 nonce 的 inline script。
  // script-src-attr 保留 'unsafe-inline'(admin 面板大量 inline onclick,需 addEventListener
  // 重構才能移除 — 列 Sprint 4;stored XSS 已由 escapeHtml 全面防護)。
  app.addHook("onRequest", async (_request, reply) => {
    const nonce = (await import("crypto")).randomBytes(16).toString("base64url");
    (reply as any).nonce = nonce;
    reply.header(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        `script-src 'self' 'nonce-${nonce}'`,
        "script-src-attr 'unsafe-inline'",
        "img-src 'self' data: https:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'self'",
      ].join("; ")
    );
  });

  // 把 nonce 注入 HTML 的每個 <script> 標籤
  function injectScriptNonce(html: string, nonce: string): string {
    return html.replace(/<script\b/g, `<script nonce="${nonce}"`);
  }

  // 2026-09-09(審查 M-1):/public/*.html 由 @fastify/static 直出,不經過 /login 等
  // 路由的 nonce 注入 → inline script 全被 script-src 擋掉 → 表單沒有 submit handler
  // → 瀏覽器走原生送出(與本次 404 事故同型態的失效路徑)。這些 .html 沒有任何對外
  // 連結,一律 301 導回有注入 nonce 的正式路由(乾淨 URL)。
  // 注意:此 hook 必須註冊在 @fastify/static 之前,否則 static 路由繼承不到。
  const PUBLIC_HTML_CLEAN_URLS: Record<string, string> = {
    login: "/login",
    apply: "/apply",
    "apply-success": "/apply-success",
    dashboard: "/dashboard",
    checkout: "/checkout",
    "forgot-password": "/forgot-password",
    "reset-password": "/reset-password",
  };
  app.addHook("onRequest", async (request, reply) => {
    const path = (request.raw.url || "").split("?")[0];
    const match = /^\/public\/([A-Za-z0-9_-]+)\.html$/.exec(path);
    if (!match) return;
    const cleanUrl = PUBLIC_HTML_CLEAN_URLS[match[1]];
    if (cleanUrl) return reply.redirect(cleanUrl, 301);
  });

  await app.register(cors, {
    origin: env.ALLOWED_ORIGINS.split(",").map((o) => o.trim()),
    credentials: true,
  });

  await app.register(cookie);
  // 部署驗證發現:OAuth token endpoint(RFC 6749)用 form-encoded,
  // 未註冊 formbody 會 415(顯式取 .default,ESM/CJS 皆可用)
  const { default: formbodyPlugin } = await import("@fastify/formbody");
  await app.register(formbodyPlugin);
  await setupRateLimit(app);

  app.setErrorHandler((error: any, _request, reply) => {
    if (error instanceof AppError) {
      reply.status(error.statusCode).send(error.toJSON());
      return;
    }

    if (error.validation) {
      reply.status(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: error.message,
        },
      });
      return;
    }

    app.log.error(error);
    reply.status(500).send({
      error: {
        code: "INTERNAL_ERROR",
        message: env.NODE_ENV === "production" ? "伺服器內部錯誤" : error.message,
      },
    });
  });

  // 服務描述：給 API client / 監控看的（GET /info 永遠回這個）
  const serviceDescriptor = () => ({
    service: "go-member",
    version: "v1.0.0",
    description: "會員管理微服務 - OAuth 2.0 + OpenID Connect",
    endpoints: {
      health: "/health",
      auth: "/api/v1/auth",
      social: "/api/v1/auth/social",
      profile: "/api/v1/profile",
      membership: "/api/v1/membership",
      oauth: "/oauth",
      roles: "/api/v1/roles",
      admin: "/api/v1/admin",
      applications: "/api/v1/applications",
      vipRoomInternal: "/api/v1/internal/vip-room",
      oidc: "/.well-known/openid-configuration",
      info: "/info",
    },
  });

  // GET /info — 服務描述（永遠 JSON，不受內容協商影響）
  app.get("/info", async () => serviceDescriptor());

  // GET / — 2026-09-22：瀏覽器導向，避免一般訪客看到 JSON 以為網站壞掉。
  //   - Accept 不含 text/html（curl / 監控 / API client）→ 回 JSON（維持原行為）
  //   - Accept 含 text/html（瀏覽器）→ 已登入導 /dashboard，未登入導 atlas 定價頁
  //   - 「已登入」= 帶 httpOnly refresh cookie（SSOT: routes/auth.ts REFRESH_COOKIE）
  //     或 Authorization: Bearer。cookie 失效時由 /dashboard 自行導去 /login。
  //   導向目標為固定字串（非使用者輸入）→ 無 open redirect 風險。
  app.get("/", async (request, reply) => {
    const accept = String(request.headers.accept ?? "");
    if (!accept.includes("text/html")) {
      return serviceDescriptor();
    }

    const cookies =
      ((request as { cookies?: Record<string, string> }).cookies ?? {});
    const hasBearer = String(request.headers.authorization ?? "").startsWith("Bearer ");
    const loggedIn = Boolean(cookies[REFRESH_COOKIE]) || hasBearer;

    return reply.redirect(
      loggedIn ? "/dashboard" : "https://atlas.goluck.uk/#pricing-detail",
      302,
    );
  });

  app.register(healthRoutes, { prefix: "/health" });

  // 公開前端頁面(申請、登入等)
  // 用 @fastify/static 服務 src/public/ 下的 HTML/JS/CSS
  // (放在 build 後,實際從 dist/public/ 服務)
  const path = await import("path");
  const fs = await import("fs");
  const fastifyStatic = (await import("@fastify/static")).default;

  // dev: src/public;prod: dist/public(同目錄結構)
  const publicDir = fs.existsSync(path.resolve(process.cwd(), "dist/public"))
    ? path.resolve(process.cwd(), "dist/public")
    : path.resolve(process.cwd(), "src/public");

  await app.register(fastifyStatic, {
    root: publicDir,
    prefix: "/public/",
    decorateReply: false,
  });

  // 品牌 logo 等上傳資源(seed/admin 寫入 uploads/logos/),掛在 /public/uploads/logos/ 下
  // 註冊在 /public/ 之後:prefix 更具體,路由優先權較高,不會被 public 靜態吃掉
  // static root = logoUploadDir 本身(不是 parent):uploads/ 其他內容不該對外暴露
  const logoUploadDir = resolveLogoUploadDir();
  fs.mkdirSync(logoUploadDir, { recursive: true });
  await app.register(fastifyStatic, {
    root: logoUploadDir,
    prefix: "/public/uploads/logos/",
    decorateReply: false,
  });

  // /apply 頁
  app.get("/apply", async (_request, reply) => {
    const html = fs.readFileSync(path.join(publicDir, "apply.html"), "utf-8");
    return reply.type("text/html").send(injectScriptNonce(html, (reply as any).nonce));
  });

  // /login 頁 — server-side 渲染 email 預填(避免 inline script scope 問題)
  app.get("/login", async (request, reply) => {
    let html = fs.readFileSync(path.join(publicDir, "login.html"), "utf-8");
    const email = (request.query as { email?: string })?.email || "";
    if (email) {
      // 用 regex 在 email input 中塞 value(通用,不依賴換行格式)
      const safeEmail = email.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      html = html.replace(
        /<input[^>]*id="email"[^>]*>/,
        (match) => {
          if (match.includes("value=")) return match;
          return match.replace(">", ' value="' + safeEmail + '">');
        }
      );
    }
    return reply.type("text/html").send(injectScriptNonce(html, (reply as any).nonce));
  });

  // 原生表單送出保護(2026-09-09):登入頁正常情況由 JS fetch POST /api/v1/auth/login;
  // 但若 inline script 因任何原因沒有執行(實際事故:HTML 誤插入 script → SyntaxError;
  // 其他情況:CSP 未帶 nonce、瀏覽器停用 JS、擴充功能阻擋),瀏覽器會改走 <form> 原生
  // 送出 → 這條路由不存在 → 使用者看到 Fastify 預設的
  // {"message":"Route POST:/login not found","error":"Not Found","statusCode":404}。
  // 這裡導回登入頁並帶明確提示,讓使用者看到可理解的畫面。
  app.post("/login", async (_request, reply) => {
    return reply.redirect("/login?error=js_required", 303);
  });

  // /forgot-password 頁(2026-09-08:獨立頁,取代 login 內嵌面板)
  app.get("/forgot-password", async (_request, reply) => {
    const html = fs.readFileSync(path.join(publicDir, "forgot-password.html"), "utf-8");
    return reply.type("text/html").send(injectScriptNonce(html, (reply as any).nonce));
  });

  // /apply-success 頁(顯示 access token + 連結)
  app.get("/apply-success", async (_request, reply) => {
    const html = fs.readFileSync(path.join(publicDir, "apply-success.html"), "utf-8");
    return reply.type("text/html").send(injectScriptNonce(html, (reply as any).nonce));
  });

  // /dashboard 頁(會員中心)
  app.get("/dashboard", async (_request, reply) => {
    const html = fs.readFileSync(path.join(publicDir, "dashboard.html"), "utf-8");
    return reply.type("text/html").send(injectScriptNonce(html, (reply as any).nonce));
  });

  // /reset-password 頁 — 讀取 ?token= 後由前端 POST /api/v1/auth/reset-password
  //（2026-08-24 UI audit P3：補齊密碼重設 UI；email 連結原本直指 API 端點）
  app.get("/reset-password", async (_request, reply) => {
    const html = fs.readFileSync(path.join(publicDir, "reset-password.html"), "utf-8");
    return reply.type("text/html").send(injectScriptNonce(html, (reply as any).nonce));
  });
  app.register(authRoutes, { prefix: "/api/v1/auth" });
  app.register(profileRoutes, { prefix: "/api/v1/profile" });
  app.register(oauthRoutes, { prefix: "/oauth" });
  app.register(oauthLoginRoutes, { prefix: "/api/v1/auth/oauth" });
  app.register(membershipRoutes, { prefix: "/api/v1/membership" });
  app.register(adminRoutes, { prefix: "/api/v1/admin" });
  app.register(adminLogosRoutes, { prefix: "/api/v1/admin" });
  // issue #1776 Phase 2: atlas 資料通道 key 管理代理(admin auth)
  app.register(adminChannelsRoutes, { prefix: "/api/v1/admin" });
  app.register(brandRoutes, { prefix: "/api/v1/brand" });
  app.register(socialAuthRoutes, { prefix: "/api/v1/auth/social" });
  app.register(roleRoutes, { prefix: "/api/v1/roles" });
  app.register(platformsRoutes, { prefix: "/api/v1/platforms" });
  app.register(platformsInternalRoutes, { prefix: "/api/v1/platforms/internal" });
  app.register(quotaRoutes, { prefix: "/api/v1/internal/quota" });
  app.register(religionRoutes, { prefix: "/api/v1/religions" });
  app.register(membershipTierRoutes, { prefix: "/api/v1/membership-tiers" });
  app.register(applicationRoutes, { prefix: "/api/v1/applications" });
  app.register(paymentRoutes, { prefix: "/api/v1/payments" });
  app.register(vipRoomInternalRoutes, { prefix: "/api/v1/internal/vip-room" });
  app.register(supportInternalRoutes, { prefix: "/api/v1/internal/support" });

  // /checkout 付款頁(A5b 之付款流程入口)
  app.get("/checkout", async (_request, reply) => {
    const htmlPath = resolve(__dirname, "../src/public/checkout.html");
    const html = readFileSync(htmlPath, "utf-8");
    reply
      .type("text/html")
      .header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
      .header("Pragma", "no-cache")
      .header("Expires", "0")
      .send(injectScriptNonce(html, (reply as any).nonce));
  });

  app.get("/admin", async (_request, reply) => {
    const htmlPath = resolve(__dirname, "../src/admin/index.html");
    const html = readFileSync(htmlPath, "utf-8");
    reply
      .type("text/html")
      .header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
      .header("Pragma", "no-cache")
      .header("Expires", "0")
      .send(injectScriptNonce(html, (reply as any).nonce));
  });

  app.get("/.well-known/openid-configuration", async () => {
    const baseUrl = env.BASE_URL;
    return {
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/oauth/authorize`,
      token_endpoint: `${baseUrl}/oauth/token`,
      userinfo_endpoint: `${baseUrl}/oauth/userinfo`,
      jwks_uri: `${baseUrl}/.well-known/jwks.json`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      scopes_supported: ["openid", "profile", "email"],
      token_endpoint_auth_methods_supported: ["client_secret_post"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
    };
  });

  app.get("/.well-known/jwks.json", async () => {
    // 暴露 RS256 公鑰,讓 atlas 等 RS consumer 透過 JWKS 拿公鑰驗 token
    // 私鑰僅在伺服器內部使用,不對外暴露
    const { getJwks } = await import("./utils/crypto");
    return getJwks();
  });

  return app;
}
