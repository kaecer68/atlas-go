import { userRepository } from "../repositories/user.repository";
import { sessionRepository } from "../repositories/session.repository";
import { createAccessToken, generateToken, hashToken } from "../utils/crypto";
import { Errors } from "../utils/errors";
import { env } from "../config/index";

interface OAuthUserInfo {
  email: string;
  displayName?: string;
  avatarUrl?: string;
  providerId: string;
}

export class SocialAuthService {
  async googleAuth(code: string, redirectUri: string, ipAddress?: string, userAgent?: string) {
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID || "",
        client_secret: env.GOOGLE_CLIENT_SECRET || "",
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });

    if (!tokenResponse.ok) {
      throw Errors.validation("Google 授權碼無效或已過期");
    }

    const tokenData = await tokenResponse.json() as { access_token: string };
    const userInfo = await this.getGoogleUserInfo(tokenData.access_token);
    return this.processOAuthUser(userInfo, "google", ipAddress, userAgent);
  }

  async lineAuth(code: string, redirectUri: string, ipAddress?: string, userAgent?: string) {
    const tokenResponse = await fetch("https://api.line.me/oauth2/v2.1/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.LINE_CLIENT_ID || "",
        client_secret: env.LINE_CLIENT_SECRET || "",
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });

    if (!tokenResponse.ok) {
      throw Errors.validation("LINE 授權碼無效或已過期");
    }

    const tokenData = await tokenResponse.json() as { access_token: string };
    const userInfo = await this.getLineUserInfo(tokenData.access_token);
    return this.processOAuthUser(userInfo, "line", ipAddress, userAgent);
  }

  /**
   * Discord OAuth2 (identify scope) — Phase 0 簡化版:不註冊新帳號,只回傳 platform_user_id
   * 給綁定流程使用。
   *
   * 注意:Phase 0 我們不做 Discord 一鍵註冊(沒有 email 欄位無法走現有 flow);
   *       Discord 綁定是「已登入用戶把 Discord 帳號連到現有 go-member 帳號」。
   *       完整 Discord 登入是 Phase 1+.
   */
  async discordIdentify(code: string, redirectUri: string): Promise<{
    platformUserId: string;
    displayName: string;
    avatarUrl?: string;
  }> {
    const clientId = env.DISCORD_CLIENT_ID || "";
    const clientSecret = env.DISCORD_CLIENT_SECRET || "";

    // 1. code → access_token
    const tokenResp = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      }),
    });
    if (!tokenResp.ok) {
      throw Errors.validation("Discord 授權碼無效或已過期");
    }
    const tokenData = await tokenResp.json() as { access_token: string };
    // 2. access_token → /users/@me
    const meResp = await fetch("https://discord.com/api/users/@me", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (!meResp.ok) {
      throw Errors.validation("無法獲取 Discord 用戶資訊");
    }
    const me = await meResp.json() as {
      id: string;
      global_name?: string | null;
      username: string;
      avatar?: string | null;
    };
    return {
      platformUserId: me.id,
      displayName: me.global_name || me.username,
      avatarUrl: me.avatar
        ? `https://cdn.discordapp.com/avatars/${me.id}/${me.avatar}.png`
        : undefined,
    };
  }

  private async getGoogleUserInfo(accessToken: string): Promise<OAuthUserInfo> {
    const response = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!response.ok) {
      throw Errors.validation("無法獲取 Google 用戶資訊");
    }

    const data = await response.json() as { email: string; name?: string; picture?: string; id: string; verified_email?: boolean };
    // 審計 P2-4:Google 未驗證 email 不得用於 social login 綁定
    if (data.verified_email !== true) {
      throw Errors.validation("Google email 未驗證,無法綁定");
    }
    return {
      email: data.email,
      displayName: data.name,
      avatarUrl: data.picture,
      providerId: data.id,
    };
  }

  private async getLineUserInfo(accessToken: string): Promise<OAuthUserInfo> {
    const response = await fetch("https://api.line.me/v2/profile", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!response.ok) {
      throw Errors.validation("無法獲取 LINE 用戶資訊");
    }

    const data = await response.json() as { userId: string; displayName?: string; pictureUrl?: string };
    return {
      email: `${data.userId}@line.user`,
      displayName: data.displayName,
      avatarUrl: data.pictureUrl,
      providerId: data.userId,
    };
  }

  private async processOAuthUser(
    userInfo: OAuthUserInfo,
    provider: "google" | "line",
    ipAddress?: string,
    userAgent?: string
  ) {
    let user = await userRepository.findByEmail(userInfo.email);

    if (!user) {
      user = await userRepository.create({
        email: userInfo.email,
        displayName: userInfo.displayName || null,
        avatarUrl: userInfo.avatarUrl || null,
        emailVerified: true,
        provider,
        providerId: userInfo.providerId,
        loginAttempts: 0,
      });
    } else if (user.provider !== provider || user.providerId !== userInfo.providerId) {
      throw Errors.validation("該電子郵件已被其他帳號使用");
    }

    if (user.deletedAt) {
      throw Errors.userNotFound();
    }

    // 審計 S1-1:banned 用戶不得經 social login 重新取得 token(與 email/password 登入一致)
    if (user.banned) {
      throw Errors.forbidden();
    }

    const refreshToken = generateToken();
    const refreshTokenHash = hashToken(refreshToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await sessionRepository.create({
      userId: user.id,
      refreshTokenHash,
      ipAddress: ipAddress || null,
      userAgent: userAgent || null,
      expiresAt,
    });

    const accessToken = await createAccessToken({ sub: user.id, email: user.email });

    return {
      accessToken,
      refreshToken,
      expiresIn: 900,
      tokenType: "Bearer",
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        provider: user.provider,
      },
    };
  }
}

export const socialAuthService = new SocialAuthService();
