import { userRepository } from "../repositories/user.repository";
import { sessionRepository } from "../repositories/session.repository";
import {
  hashPassword,
  verifyPassword,
  generateToken,
  hashToken,
  createAccessToken,
  verifyAccessToken,
  type AccessTokenPayload,
} from "../utils/crypto";
import { Errors } from "../utils/errors";
import { env } from "../config/index";
import { sendVerificationEmail, sendWelcomeEmail } from "./email.service";


const LOGIN_LOCKOUT_MINUTES = 15;
// 審計 Sprint 3:refresh token 效期 24h(原 7d,縮小被竊損害窗口)
const REFRESH_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_LOGIN_ATTEMPTS = 5;
const VERIFICATION_TOKEN_EXPIRES_HOURS = 72;

// 依用戶計算 access token payload(tier claim):
//  - membershipExpiresAt 過期 → tier 降為 free + expiresAt 清空(商業保護)
//  - 有效 → 用目前 tier
export function resolveAccessTokenPayload(user: {
  id: string;
  email: string;
  role?: string | null;
  membershipTier: string | null;
  membershipExpiresAt: Date | null;
  trialEndsAt?: Date | null;
  mcpPlan?: string | null;
  mcpExpiresAt?: Date | null;
}): AccessTokenPayload {
  const now = new Date();
  const expired = user.membershipExpiresAt
    ? user.membershipExpiresAt.getTime() <= now.getTime()
    : false;

  // trial 未過期且無付費 tier → 視同 basic(白銀)體驗期
  const trialActive = !!user.trialEndsAt && user.trialEndsAt.getTime() > now.getTime();
  const effectiveTier = expired
    ? "free"
    : (user.membershipTier && user.membershipTier !== "free" ? user.membershipTier : (trialActive ? "basic" : "free"));

  // MCP 分級僅 platinum 有效;membership 降級/過期或 mcp 到期 → none
  let effectiveMcp = "none";
  if (effectiveTier === "platinum" && user.mcpPlan && user.mcpPlan !== "none") {
    const mcpExpired = user.mcpExpiresAt
      ? user.mcpExpiresAt.getTime() <= now.getTime()
      : false;
    if (!mcpExpired) effectiveMcp = user.mcpPlan;
  }

  return {
    sub: user.id,
    email: user.email,
    role: user.role || "user",
    tier: effectiveTier,
    mcpPlan: effectiveMcp,
    // 無付費到期日 → trial 期間用 trial_ends_at 當顯示到期
    membershipExpiresAt: expired || (!user.membershipExpiresAt && !trialActive)
      ? ""
      : (user.membershipExpiresAt || user.trialEndsAt)!.toISOString(),
  };
}

/**
 * 統一會員狀態視圖(審計 S1-6):/profile、/membership 與 JWT claim 使用同一套
 * 有效等級邏輯 — trial 期間視同 basic、到期降 free、status 依實際有效期。
 * (修復:JWT 說 basic、profile 說 free/expired 的不一致)
 */
function resolveMembershipView(user: {
  membershipTier: string | null;
  membershipExpiresAt: Date | null;
  trialEndsAt?: Date | null;
  mcpPlan?: string | null;
  mcpExpiresAt?: Date | null;
}): { tier: string; status: string; expiresAt: Date | null; mcpPlan: string; mcpExpiresAt: Date | null } {
  const now = new Date();
  const expired = user.membershipExpiresAt
    ? user.membershipExpiresAt.getTime() <= now.getTime()
    : false;
  const trialActive = !!user.trialEndsAt && user.trialEndsAt.getTime() > now.getTime();

  const tier = expired
    ? "free"
    : user.membershipTier && user.membershipTier !== "free"
      ? user.membershipTier
      : trialActive ? "basic" : "free";

  const active = (!expired && !!user.membershipTier && user.membershipTier !== "free") || trialActive;

  let effectiveMcp = "none";
  if (tier === "platinum" && user.mcpPlan && user.mcpPlan !== "none") {
    const mcpExpired = user.mcpExpiresAt ? user.mcpExpiresAt.getTime() <= now.getTime() : false;
    if (!mcpExpired) effectiveMcp = user.mcpPlan;
  }

  return {
    tier,
    status: active ? "active" : "expired",
    expiresAt: active ? (user.membershipExpiresAt ?? user.trialEndsAt ?? null) : null,
    mcpPlan: effectiveMcp,
    mcpExpiresAt: user.mcpExpiresAt ?? null,
  };
}

export class UserService {
  async register(email: string, password: string) {
    const existingUser = await userRepository.findByEmail(email);
    if (existingUser) {
      throw Errors.emailAlreadyExists();
    }

    const passwordHash = await hashPassword(password);
    const verificationToken = generateToken();
    const verificationTokenExpires = new Date(
      Date.now() + VERIFICATION_TOKEN_EXPIRES_HOURS * 60 * 60 * 1000
    );

    const user = await userRepository.create({
      email,
      passwordHash,
      verificationToken,
      verificationTokenExpires,
      emailVerified: false,
      loginAttempts: 0,
    });

    await sendVerificationEmail(email, verificationToken);

    return {
      id: user.id,
      email: user.email,
      message: "註冊成功，請檢查電子郵件完成驗證",
    };
  }

  async verifyEmail(token: string) {
    const user = await userRepository.findByVerificationToken(token);
    if (!user) {
      throw Errors.validation("無效或過期的驗證連結");
    }

    await userRepository.update(user.id, {
      emailVerified: true,
      verificationToken: null,
      verificationTokenExpires: null,
    });

    await sendWelcomeEmail(user.email);

    return { message: "電子郵件驗證成功" };
  }

  async login(email: string, password: string, ipAddress?: string, userAgent?: string) {
    // 審查回饋(PR #25 follow-up):login rate limit 已由 route preHandler
    // (makeEmailRateLimit "login",5,60)統一執行,service 內不再重複計數 —
    // 原本雙重 increment 讓 5 次/60s 實際只剩 3 次。

    const user = await userRepository.findByEmail(email);
    if (!user) {
      throw Errors.invalidCredentials();
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      const remainingMinutes = Math.ceil(
        (user.lockedUntil.getTime() - Date.now()) / (60 * 1000)
      );
      throw Errors.accountLocked(remainingMinutes);
    }

    const isValid = await verifyPassword(user.passwordHash!, password);
    if (!isValid) {
      const newAttempts = user.loginAttempts + 1;
      const updateData: Parameters<typeof userRepository.update>[1] = {
        loginAttempts: newAttempts,
      };

      if (newAttempts >= MAX_LOGIN_ATTEMPTS) {
        updateData.lockedUntil = new Date(Date.now() + LOGIN_LOCKOUT_MINUTES * 60 * 1000);
        updateData.loginAttempts = 0;
      }

      await userRepository.update(user.id, updateData);
      throw Errors.invalidCredentials();
    }

    // 黑名單檢查(最高優先級):被 ban 的 user 任何時候都不能登入
    if (user.banned) {
      throw Errors.forbidden();
    }

    // 申請審核狀態檢查(優先於 emailVerified):
    //   - pending: 申請未審核,等待 admin 處理
    //   - rejected: 申請被拒絕
    //   - suspended: admin 停用
    // admin 人工審核通過 = 隱含 verify 過 email(整個申請已看過),所以 status check 在前
    if (user.status !== "approved") {
      throw Errors.forbidden();
    }

    if (!user.emailVerified) {
      throw Errors.emailNotVerified();
    }

    await userRepository.update(user.id, {
      loginAttempts: 0,
      lockedUntil: null,
    });

    const refreshToken = generateToken();
    const refreshTokenHash = hashToken(refreshToken);
    // 審計 Sprint 3:refresh TTL 7d → 24h(縮小 stolen token 損害窗口)
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);

    await sessionRepository.create({
      userId: user.id,
      refreshTokenHash,
      ipAddress: ipAddress || null,
      userAgent: userAgent || null,
      expiresAt,
    });

    const accessToken = await createAccessToken(resolveAccessTokenPayload(user));

    return {
      accessToken,
      refreshToken,
      expiresIn: 900,
      tokenType: "Bearer",
    };
  }

  async refreshToken(refreshToken: string, userAgent?: string, ipAddress?: string) {
    const refreshTokenHash = hashToken(refreshToken);
    const session = await sessionRepository.findByRefreshTokenHash(refreshTokenHash);

    if (!session) {
      throw Errors.invalidToken();
    }

    const user = await userRepository.findById(session.userId);
    if (!user || user.deletedAt) {
      throw Errors.userNotFound();
    }

    if (user.banned) {
      throw Errors.forbidden();
    }

    if (user.status !== "approved") {
      throw Errors.forbidden();
    }

    // Token rotation: invalidate old session and create new one
    await sessionRepository.delete(session.id);

    const newRefreshToken = generateToken();
    const newRefreshTokenHash = hashToken(newRefreshToken);
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);

    await sessionRepository.create({
      userId: user.id,
      refreshTokenHash: newRefreshTokenHash,
      userAgent: userAgent || session.userAgent,
      ipAddress: ipAddress || session.ipAddress,
      expiresAt,
    });

    const accessToken = await createAccessToken(resolveAccessTokenPayload(user));

    return {
      accessToken,
      refreshToken: newRefreshToken,
      expiresIn: 900,
      tokenType: "Bearer",
    };
  }

  async logout(refreshToken: string) {
    const refreshTokenHash = hashToken(refreshToken);
    const session = await sessionRepository.findByRefreshTokenHash(refreshTokenHash);

    if (session) {
      await sessionRepository.delete(session.id);
    }

    return { message: "登出成功" };
  }

  async getProfile(userId: string) {
    const user = await userRepository.findById(userId);
    if (!user || user.deletedAt) {
      throw Errors.userNotFound();
    }

    const mv = resolveMembershipView(user);
    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl,
      emailVerified: user.emailVerified,
      membershipTier: mv.tier,
      membershipExpiresAt: mv.expiresAt,
      mcpPlan: mv.mcpPlan,
      mcpExpiresAt: mv.mcpExpiresAt,
      locale: user.locale,
      timezone: user.timezone,
      personaWeights: user.personaWeights ? JSON.parse(user.personaWeights) : null,
      tonePreferences: user.tonePreferences ? JSON.parse(user.tonePreferences) : null,
      blockedStyles: user.blockedStyles,
      createdAt: user.createdAt,
    };
  }

  async updateProfile(userId: string, data: {
    displayName?: string;
    avatarUrl?: string;
    locale?: string;
    timezone?: string;
    personaWeights?: Record<string, number> | null;
    tonePreferences?: Record<string, any> | null;
    blockedStyles?: string[] | null;
  }) {
    const user = await userRepository.findById(userId);
    if (!user || user.deletedAt) {
      throw Errors.userNotFound();
    }

    const updateData: Parameters<typeof userRepository.update>[1] = {
      displayName: data.displayName,
      avatarUrl: data.avatarUrl,
      locale: data.locale,
      timezone: data.timezone,
    };

    if (data.personaWeights !== undefined) {
      updateData.personaWeights = data.personaWeights ? JSON.stringify(data.personaWeights) : null;
    }

    if (data.tonePreferences !== undefined) {
      updateData.tonePreferences = data.tonePreferences ? JSON.stringify(data.tonePreferences) : null;
    }

    if (data.blockedStyles !== undefined) {
      updateData.blockedStyles = data.blockedStyles;
    }

    const updated = await userRepository.update(userId, updateData);

    return {
      id: updated.id,
      email: updated.email,
      displayName: updated.displayName,
      avatarUrl: updated.avatarUrl,
      emailVerified: updated.emailVerified,
      membershipTier: updated.membershipTier,
      locale: updated.locale,
      timezone: updated.timezone,
      personaWeights: updated.personaWeights ? JSON.parse(updated.personaWeights) : null,
      tonePreferences: updated.tonePreferences ? JSON.parse(updated.tonePreferences) : null,
      blockedStyles: updated.blockedStyles,
      updatedAt: updated.updatedAt,
    };
  }

  async forgotPassword(email: string) {
    const user = await userRepository.findByEmail(email);
    if (!user) {
      return { message: "如果該電子郵件存在，我們已發送密碼重置連結" };
    }

    const resetToken = generateToken();
    const resetTokenExpires = new Date(Date.now() + 60 * 60 * 1000);

    await userRepository.update(user.id, {
      resetToken,
      resetTokenExpires,
    });

    const { sendPasswordResetEmail, isSmtpConfigured } = await import("./email.service");
    await sendPasswordResetEmail(email, resetToken);

    const result: { message: string; devResetUrl?: string } = {
      message: "如果該電子郵件存在，我們已發送密碼重置連結",
    };
    // Dev fallback:未設 SMTP 時信件只會 console.log,用戶永遠收不到 → 「忘記密碼無效」。
    // 非 production 且未設 SMTP → 附帶 devResetUrl,讓忘記密碼流程在本地可完整驗證
    // (production 絕不回傳 token,維持防帳號列舉設計)。
    if (!isSmtpConfigured() && env.NODE_ENV !== "production") {
      result.devResetUrl = `${env.BASE_URL}/reset-password?token=${resetToken}`;
    }
    return result;
  }

  async resetPassword(token: string, newPassword: string) {
    // 2026-08-24 UI audit P3：resetToken 為 UUID；非 UUID 的 token 直接回
    // 明確的驗證錯誤，避免 Postgres uuid 型別錯誤導致 500。
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!UUID_RE.test(token)) {
      throw Errors.validation("無效或過期的重置連結");
    }
    const user = await userRepository.findByResetToken(token);
    if (!user || !user.resetTokenExpires || user.resetTokenExpires < new Date()) {
      throw Errors.validation("無效或過期的重置連結");
    }

    const passwordHash = await hashPassword(newPassword);
    await userRepository.update(user.id, {
      passwordHash,
      resetToken: null,
      resetTokenExpires: null,
      // 2026-09-08:能收到重設信 = 證明信箱所有權 → 視為已驗證。
      // (production 實例:申請流程建的帳號 email_verified=false,重置密碼後
      //  登入被 EMAIL_NOT_VERIFIED 擋下,前端卻顯示「密碼錯誤」的誤導體驗)
      emailVerified: true,
      // 順帶清掉失敗計數與鎖定,避免重置後立刻被殘留狀態卡住
      loginAttempts: 0,
      lockedUntil: null,
    });

    await sessionRepository.deleteByUserId(user.id);

    return { message: "密碼重置成功，請使用新密碼登入" };
  }

  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const user = await userRepository.findById(userId);
    if (!user || user.deletedAt) {
      throw Errors.userNotFound();
    }

    const isValid = await verifyPassword(user.passwordHash!, currentPassword);
    if (!isValid) {
      throw Errors.invalidCredentials();
    }

    const newPasswordHash = await hashPassword(newPassword);
    await userRepository.update(userId, { passwordHash: newPasswordHash });

    await sessionRepository.deleteByUserId(userId);

    return { message: "密碼已更新，請重新登入" };
  }

  async getMembership(userId: string) {
    const user = await userRepository.findById(userId);
    if (!user || user.deletedAt) {
      throw Errors.userNotFound();
    }

    const mv = resolveMembershipView(user);
    return {
      tier: mv.tier,
      status: mv.status,
      expiresAt: mv.expiresAt,
      mcpPlan: mv.mcpPlan,
      mcpExpiresAt: mv.mcpExpiresAt,
    };
  }

  async verifyAccessToken(token: string) {
    try {
      const payload = await verifyAccessToken(token);
      if (!payload.sub) {
        throw Errors.invalidToken();
      }

      const user = await userRepository.findById(payload.sub as string);
      if (!user || user.deletedAt) {
        throw Errors.userNotFound();
      }
      // 審計 S1-1:banned 用戶的既有 access token 立即失效(authenticate 全線生效)
      if (user.banned) {
        throw Errors.forbidden();
      }

      return { userId: user.id, email: user.email };
    } catch {
      throw Errors.unauthorized();
    }
  }
}

export const userService = new UserService();
