import { oauthClientRepository, oauthAuthorizationCodeRepository } from "../repositories/oauth.repository";
import { userRepository } from "../repositories/user.repository";
import { generateToken, hashToken, createAccessToken, createRefreshToken, createIdToken, verifyAccessToken } from "../utils/crypto";
import { Errors } from "../utils/errors";
import { sessionRepository } from "../repositories/session.repository";
import * as crypto from "crypto";

// PKCE(RFC 7636):SHA-256 + base64url(審計 P2-3)
function sha256(input: string): Buffer {
  return crypto.createHash("sha256").update(input).digest();
}
function base64urlEncode(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export class OAuthService {
  async validateAuthorizeRequest(params: {
    clientId: string;
    redirectUri: string;
    scope?: string;
    responseType: string;
  }) {
    if (params.responseType !== "code") {
      throw Errors.validation("不支援的 response_type", "response_type");
    }

    const client = await oauthClientRepository.findByClientId(params.clientId);
    if (!client) {
      throw Errors.invalidClient();
    }

    if (!client.redirectUris.includes(params.redirectUri)) {
      throw Errors.invalidRedirectUri();
    }

    const scopes = params.scope ? params.scope.split(" ").filter(Boolean) : ["openid"];
    const allowedScopes = client.scopes || ["openid", "profile", "email"];
    const invalidScopes = scopes.filter((s) => !allowedScopes.includes(s));
    if (invalidScopes.length > 0) {
      throw Errors.validation(`無效的 scope: ${invalidScopes.join(", ")}`, "scope");
    }

    return { client, scopes };
  }

  async createAuthorizationCode(params: {
    clientId: string;
    userId: string;
    redirectUri: string;
    scopes: string[];
    codeChallenge?: string;
    codeChallengeMethod?: string;
  }) {
    const code = generateToken();
    const codeHash = hashToken(code);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await oauthAuthorizationCodeRepository.create({
      clientId: params.clientId,
      userId: params.userId,
      codeHash,
      redirectUri: params.redirectUri,
      scopes: params.scopes,
      expiresAt,
      // PKCE(審計 P2-3)
      codeChallenge: params.codeChallenge || null,
      codeChallengeMethod: params.codeChallengeMethod || null,
    });

    return code;
  }

  async exchangeCodeForToken(params: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    codeVerifier?: string;
  }) {
    const client = await oauthClientRepository.findByClientId(params.clientId);
    if (!client) {
      throw Errors.invalidClient();
    }

    const isValidSecret = await oauthClientRepository.verifyClientSecret(
      params.clientId,
      params.clientSecret
    );
    if (!isValidSecret) {
      throw Errors.invalidClient();
    }

    const codeHash = hashToken(params.code);
    const authCode = await oauthAuthorizationCodeRepository.findByCodeHash(codeHash);

    if (!authCode) {
      throw Errors.invalidGrant();
    }

    if (authCode.used) {
      throw Errors.invalidGrant();
    }

    if (authCode.expiresAt < new Date()) {
      throw Errors.invalidGrant();
    }

    if (authCode.redirectUri !== params.redirectUri) {
      throw Errors.invalidRedirectUri();
    }

    if (authCode.clientId !== params.clientId) {
      throw Errors.invalidClient();
    }

    // PKCE(RFC 7636,審計 P2-3):授權碼綁定了 code_challenge → 必須驗證 code_verifier
    if (authCode.codeChallenge) {
      const verifier = params.codeVerifier;
      if (!verifier) {
        throw Errors.invalidGrant();
      }
      const method = authCode.codeChallengeMethod || "S256";
      const challenge = method === "plain"
        ? verifier
        : base64urlEncode(sha256(verifier));
      if (challenge !== authCode.codeChallenge) {
        throw Errors.invalidGrant();
      }
    }

    await oauthAuthorizationCodeRepository.markAsUsed(authCode.id);

    const user = await userRepository.findById(authCode.userId);
    if (!user || user.deletedAt) {
      throw Errors.userNotFound();
    }

    const accessToken = await createAccessToken({ sub: user.id, email: user.email });
    const refreshToken = await createRefreshToken({ sub: user.id });
    const idToken = await createIdToken({
      sub: user.id,
      email: user.email,
      displayName: user.displayName,
      emailVerified: user.emailVerified,
    });

    const refreshTokenHash = hashToken(refreshToken);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await sessionRepository.create({
      userId: user.id,
      refreshTokenHash,
      expiresAt,
    });

    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      id_token: idToken,
      token_type: "Bearer",
      expires_in: 900,
      scope: authCode.scopes.join(" "),
    };
  }

  async getUserInfo(accessToken: string) {
    const payload = await verifyAccessToken(accessToken);

    if (!payload.sub) {
      throw Errors.unauthorized();
    }

    const user = await userRepository.findById(payload.sub as string);
    if (!user || user.deletedAt) {
      throw Errors.userNotFound();
    }

    return {
      sub: user.id,
      email: user.email,
      email_verified: user.emailVerified,
      name: user.displayName,
      picture: user.avatarUrl,
    };
  }

  async revokeToken(token: string) {
    const refreshTokenHash = hashToken(token);
    const session = await sessionRepository.findByRefreshTokenHash(refreshTokenHash);

    if (session) {
      await sessionRepository.delete(session.id);
    }

    return { message: "Token 已撤回" };
  }
}

export const oauthService = new OAuthService();
