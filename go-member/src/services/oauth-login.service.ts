import { userRepository } from "../repositories/user.repository";
import { hashPassword, createAccessToken, createRefreshToken } from "../utils/crypto";
import { Errors } from "../utils/errors";
import { isDevMocksEnabled } from "../config/index";
import { sanitizeRedirect } from "../utils/redirect";
import * as crypto from "crypto";

// ─────────────────────────────────────────────────────────────
// OAuth 提供者配置
// ─────────────────────────────────────────────────────────────
export type OAuthProvider = "google" | "line";

export interface OAuthProfile {
  provider: OAuthProvider;
  providerId: string; // provider 給的 user id (sub claim)
  email: string;
  name: string | null;
  picture: string | null;
}

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  scopes: string[];
}

const GOOGLE_CONFIG: OAuthConfig = {
  // 視 placeholder("your-google-client-id...")為未設定,讓 dev mode 走 mock
  clientId: (process.env.GOOGLE_CLIENT_ID || "").startsWith("your-") ? "" : (process.env.GOOGLE_CLIENT_ID || ""),
  clientSecret: (process.env.GOOGLE_CLIENT_SECRET || "").startsWith("your-") ? "" : (process.env.GOOGLE_CLIENT_SECRET || ""),
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  userInfoUrl: "https://www.googleapis.com/oauth2/v3/userinfo",
  scopes: ["openid", "email", "profile"],
};

const LINE_CONFIG: OAuthConfig = {
  clientId: (process.env.LINE_CLIENT_ID || "").startsWith("your-") ? "" : (process.env.LINE_CLIENT_ID || ""),
  clientSecret: (process.env.LINE_CLIENT_SECRET || "").startsWith("your-") ? "" : (process.env.LINE_CLIENT_SECRET || ""),
  authorizeUrl: "https://access.line.me/oauth2/v2.1/authorize",
  tokenUrl: "https://api.line.me/oauth2/v2.1/token",
  userInfoUrl: "https://api.line.me/v2/profile",
  scopes: ["profile", "openid", "email"],
};

function getConfig(provider: OAuthProvider): OAuthConfig {
  return provider === "google" ? GOOGLE_CONFIG : LINE_CONFIG;
}

// ─────────────────────────────────────────────────────────────
// State 管理(CSRF 防護,用 in-memory Map,production 應該用 Redis)
// dev 模式:簡化版即可
// ─────────────────────────────────────────────────────────────
const stateStore = new Map<string, { provider: OAuthProvider; createdAt: number; redirect?: string }>();
const STATE_TTL_MS = 10 * 60 * 1000; // 10 分鐘

function generateState(provider: OAuthProvider, redirect?: string): string {
  const state = crypto.randomBytes(32).toString("hex");
  stateStore.set(state, { provider, createdAt: Date.now(), redirect });
  // 清理過期 state
  for (const [k, v] of stateStore.entries()) {
    if (Date.now() - v.createdAt > STATE_TTL_MS) {
      stateStore.delete(k);
    }
  }
  return state;
}

function validateState(state: string): { provider: OAuthProvider; redirect?: string } | null {
  const entry = stateStore.get(state);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > STATE_TTL_MS) {
    stateStore.delete(state);
    return null;
  }
  stateStore.delete(state); // 一次性使用
  return { provider: entry.provider, redirect: entry.redirect };
}

// ─────────────────────────────────────────────────────────────
// 建 authorize URL
// ─────────────────────────────────────────────────────────────
export function buildAuthorizeUrl(
  provider: OAuthProvider,
  baseUrl: string,
  redirectAfter?: string
): { url: string; configured: boolean } {
  const config = getConfig(provider);
  if (!config.clientId) {
    return { url: "", configured: false };
  }
  // 安全:redirect 進 state 前先白名單(open redirect 防護;見 utils/redirect.ts)
  const state = generateState(provider, sanitizeRedirect(redirectAfter) || undefined);
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: `${baseUrl}/api/v1/auth/oauth/${provider}/callback`,
    response_type: "code",
    scope: config.scopes.join(" "),
    state,
  });
  return { url: `${config.authorizeUrl}?${params}`, configured: true };
}

// ─────────────────────────────────────────────────────────────
// 用 code 換 access_token
// ─────────────────────────────────────────────────────────────
interface ExchangedTokens {
  accessToken: string;
  /** LINE:verify 端點驗身份要的是 id_token(JWT),不是 access_token */
  idToken?: string;
}

async function exchangeCode(
  provider: OAuthProvider,
  code: string,
  baseUrl: string
): Promise<ExchangedTokens> {
  const config = getConfig(provider);
  const body = new URLSearchParams({
    code,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: `${baseUrl}/api/v1/auth/oauth/${provider}/callback`,
    grant_type: "authorization_code",
  });

  const res = await fetch(config.tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!res.ok) {
    throw new Error(`token exchange failed: ${res.status}`);
  }
  const data = (await res.json()) as { access_token?: string; id_token?: string };
  if (!data.access_token) {
    throw new Error("no access_token in response");
  }
  return { accessToken: data.access_token, idToken: data.id_token };
}

// ─────────────────────────────────────────────────────────────
// 用 access_token 拿 user info
// ─────────────────────────────────────────────────────────────
async function fetchUserInfo(
  provider: OAuthProvider,
  tokens: ExchangedTokens
): Promise<OAuthProfile> {
  const config = getConfig(provider);

  if (provider === "google") {
    const res = await fetch(config.userInfoUrl, {
      headers: { Authorization: `Bearer ${tokens.accessToken}` },
    });
    if (!res.ok) throw new Error(`google userinfo failed: ${res.status}`);
    const data = (await res.json()) as {
      sub: string;
      email: string;
      email_verified?: boolean;
      name?: string;
      picture?: string;
    };
    // 審計 P2-4:Google 未驗證 email 的帳號不得用於登入/綁定
    // (防止攻擊者用未驗證 email 綁定/覆寫既有用戶)
    if (data.email_verified !== true) {
      throw new Error("google email not verified");
    }
    return {
      provider: "google",
      providerId: data.sub,
      email: data.email,
      name: data.name || null,
      picture: data.picture || null,
    };
  } else {
    // LINE:verify 端點驗身份要的是 token response 的 id_token(JWT),
    // 不是 access_token(傳 access_token 會回 400 — 2026-09-07 實測修復)
    if (!tokens.idToken) {
      throw Errors.validation("LINE 未回傳 id_token(需 openid scope)");
    }
    const idTokenRes = await fetch(
      "https://api.line.me/oauth2/v2.1/verify",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          id_token: tokens.idToken,
          client_id: config.clientId,
        }).toString(),
      }
    );
    if (!idTokenRes.ok) {
      throw Errors.validation(`LINE 身份驗證失敗(${idTokenRes.status}),請重新登入`);
    }
    const data = (await idTokenRes.json()) as {
      sub: string;
      email?: string;
      name?: string;
      picture?: string;
    };
    return {
      provider: "line",
      providerId: data.sub,
      email: data.email || `${data.sub}@line.local`, // LINE 不一定給 email
      name: data.name || null,
      picture: data.picture || null,
    };
  }
}

// ─────────────────────────────────────────────────────────────
// 處理 OAuth callback — 用 profile 找或建 user,回 token
// ─────────────────────────────────────────────────────────────
export async function handleCallback(
  provider: OAuthProvider,
  code: string,
  state: string,
  baseUrl: string
): Promise<{
  user: { id: string; email: string };
  tokens: { accessToken: string; refreshToken: string; expiresIn: number };
  isNewUser: boolean;
  redirectAfter?: string;
}> {
  // 1. validate state
  const stateData = validateState(state);
  if (!stateData || stateData.provider !== provider) {
    throw Errors.validation("invalid or expired state");
  }

  // 2. exchange code → tokens
  const tokens = await exchangeCode(provider, code, baseUrl);

  // 3. fetch user info
  const profile = await fetchUserInfo(provider, tokens);

  // 4. 找現有 user(by provider+providerId, 或 by email)
  let user = await userRepository.findByProvider(profile.provider, profile.providerId);
  let isNewUser = false;

  if (!user) {
    // 沒找到 OAuth link,試 email(可能是先用 email/password 註冊)
    user = await userRepository.findByEmail(profile.email);

    if (user) {
      // link OAuth 到既有 user
      user = await userRepository.linkProvider(user.id, profile.provider, profile.providerId);
    } else {
      // 完全新用戶:直接建立,status=approved(OAuth provider 已 verify email)
      const randomPassword = crypto.randomBytes(32).toString("hex");
      const passwordHash = await hashPassword(randomPassword);
      user = await userRepository.create({
        email: profile.email,
        passwordHash,
        name: profile.name,
        status: "approved", // OAuth 已 verify email → 直接 approved
        emailVerified: true,
        provider: profile.provider,
        providerId: profile.providerId,
        loginAttempts: 0,
      });
      isNewUser = true;
    }
  }

  // 5. banned check
  if (user.banned) {
    throw Errors.forbidden();
  }

  // 6. 發 token
  const access = await createAccessToken({ sub: user.id, email: user.email });
  const refresh = await createRefreshToken({ sub: user.id });

  return {
    user: { id: user.id, email: user.email },
    tokens: { accessToken: access, refreshToken: refresh, expiresIn: 900 },
    isNewUser,
    redirectAfter: sanitizeRedirect(stateData.redirect) || undefined,
  };
}

// ─────────────────────────────────────────────────────────────
// Dev mock — 在 dev mode 提供假的 OAuth flow(無需真 client)
// ─────────────────────────────────────────────────────────────
export function isDevMockEnabled(): boolean {
  return isDevMocksEnabled();
}

/**
 * Dev mock:模擬 OAuth provider 的 callback。
 * 前端在沒有真 OAuth client 時,可以用這個 URL 直接「登入」指定 email。
 * 
 * URL: /api/v1/auth/oauth/mock-{provider}?email=test@example.com&name=Test&redirect=/apply
 * → 直接建立或找 user,回 token
 */
export async function handleDevMockCallback(
  provider: OAuthProvider,
  email: string,
  name?: string,
  redirectAfter?: string
): Promise<{
  user: { id: string; email: string };
  tokens: { accessToken: string; refreshToken: string; expiresIn: number };
  isNewUser: boolean;
  redirectAfter?: string;
}> {
  if (!isDevMockEnabled()) {
    throw Errors.forbidden(); // production 不允許 mock
  }

  let user = await userRepository.findByEmail(email);
  let isNewUser = false;

  if (user) {
    // 既有 user,link OAuth(若還沒)
    if (user.provider !== provider || user.providerId !== `mock-${provider}-${email}`) {
      user = await userRepository.linkProvider(
        user.id,
        provider,
        `mock-${provider}-${email}`
      );
    }
  } else {
    // 新 user
    const randomPassword = crypto.randomBytes(32).toString("hex");
    const passwordHash = await hashPassword(randomPassword);
    user = await userRepository.create({
      email,
      passwordHash,
      name: name || email.split("@")[0],
      status: "approved",
      emailVerified: true,
      provider,
      providerId: `mock-${provider}-${email}`,
      loginAttempts: 0,
    });
    isNewUser = true;
  }

  if (user.banned) {
    throw Errors.forbidden();
  }

  const access = await createAccessToken({ sub: user.id, email: user.email });
  const refresh = await createRefreshToken({ sub: user.id });

  return {
    user: { id: user.id, email: user.email },
    tokens: { accessToken: access, refreshToken: refresh, expiresIn: 900 },
    isNewUser,
    // 安全:redirect 白名單(open redirect 防護)
    redirectAfter: sanitizeRedirect(redirectAfter) || undefined,
  };
}

// ─────────────────────────────────────────────────────────────
// Service instance(供 routes 使用)
// ─────────────────────────────────────────────────────────────
export class OAuthLoginService {
  handleCallback = handleCallback;
  buildAuthorizeUrl = buildAuthorizeUrl;
  handleDevMockCallback = handleDevMockCallback;
  isDevMockEnabled = isDevMockEnabled;
}

export const oauthLoginService = new OAuthLoginService();
