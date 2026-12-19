import argon2 from "argon2";
import {
  SignJWT,
  jwtVerify,
  type JWTPayload,
  type JWK,
  importPKCS8,
  exportJWK,
} from "jose";
import { v4 as uuidv4 } from "uuid";
import { createHash, generateKeyPairSync } from "crypto";
import * as fs from "fs";
import { env } from "../config";

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 65536,
  timeCost: 3,
  parallelism: 4,
} as const;

// ─────────────────────────────────────────────────────────────
// RSA keypair 管理 (lazy async init + memoize)
//   優先序:JWT_PRIVATE_KEY (inline PEM) → JWT_PRIVATE_KEY_PATH (讀檔) → dev auto-gen
//   production 必須設其中之一;dev 沒設會自動生成 ephemeral keypair(每次重啟換 key)
//   RS256 + JWKS:atlas 透過 /.well-known/jwks.json 拿公鑰驗 token
// ─────────────────────────────────────────────────────────────
type KeyPair = {
  privateKey: Awaited<ReturnType<typeof importPKCS8>>;
  publicKey: Awaited<ReturnType<typeof importPKCS8>>;
  kid: string;
};
let _keyPairPromise: Promise<KeyPair> | null = null;

function deriveKid(jwk: JWK): string {
  // kid 從公鑰的 n 派生(SHA-256 前 16 字元),確保 JWKS consumer 可對應
  const material = `${jwk.kty}:${(jwk as { n?: string }).n || ""}`;
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

async function loadKeyPair(): Promise<KeyPair> {
  let pem: string | undefined;

  if (env.JWT_PRIVATE_KEY) {
    pem = env.JWT_PRIVATE_KEY;
  } else if (env.JWT_PRIVATE_KEY_PATH) {
    try {
      pem = fs.readFileSync(env.JWT_PRIVATE_KEY_PATH, "utf-8");
    } catch (err) {
      throw new Error(
        `Failed to read JWT_PRIVATE_KEY_PATH (${env.JWT_PRIVATE_KEY_PATH}): ${(err as Error).message}`
      );
    }
  }

  if (pem) {
    const privateKey = await importPKCS8(pem, "RS256");
    const jwk = await exportJWK(privateKey);
    const publicKey = privateKey; // jose crypto keys are private+public combined
    return { privateKey, publicKey, kid: deriveKid(jwk) };
  }

  // 沒設 → dev mode 自動生成;production 報錯
  if (env.NODE_ENV === "production") {
    throw new Error(
      "JWT_PRIVATE_KEY or JWT_PRIVATE_KEY_PATH must be set in production"
    );
  }
  console.warn(
    "[crypto] No JWT_PRIVATE_KEY set; generating ephemeral RSA keypair (DEV ONLY). " +
      "Tokens will not survive a restart."
  );
  const { privateKey: privPem } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const privateKey = await importPKCS8(privPem as unknown as string, "RS256");
  const jwk = await exportJWK(privateKey);
  return { privateKey, publicKey: privateKey, kid: deriveKid(jwk) };
}

function getKeyPair(): Promise<KeyPair> {
  if (!_keyPairPromise) {
    _keyPairPromise = loadKeyPair().catch((err) => {
      _keyPairPromise = null; // 重試機會
      throw err;
    });
  }
  return _keyPairPromise;
}

// ─────────────────────────────────────────────────────────────
// Password hashing (unchanged)
// ─────────────────────────────────────────────────────────────
export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  return argon2.verify(hash, password);
}

export function generateToken(): string {
  return uuidv4();
}

// ─────────────────────────────────────────────────────────────
// JWT (RS256 only;HS256 legacy fallback 已於審計 PR-3 移除 — 公開已知 JWT_SECRET 可偽造 token)
// ─────────────────────────────────────────────────────────────
const ACCESS_TOKEN_TTL = "15m";
const REFRESH_TOKEN_TTL = "7d";
const ID_TOKEN_TTL = "1h";

async function signJwt(
  payload: Record<string, unknown> | AccessTokenPayload,
  ttl: string
): Promise<string> {
  const { privateKey, kid } = await getKeyPair();
  return new SignJWT(payload as Record<string, unknown> & { sub?: string })
    .setProtectedHeader({ alg: "RS256", typ: "JWT", kid })
    .setIssuedAt()
    .setExpirationTime(ttl)
    .setSubject(String(payload.sub || ""))
    .sign(privateKey);
}

export interface AccessTokenPayload {
  sub: string;
  email: string;
  role?: string;                 // 帳號角色(user/admin)- 前端入口分流用
  tier?: string;                 // 會員等級(free/basic/pro/platinum)
  membershipExpiresAt?: string;  // ISO8601(過期 → 空)
  mcpPlan?: string;              // MCP 接入分級(none/basic/advanced/premium; 僅 platinum 有效)
}

export async function createAccessToken(payload: AccessTokenPayload): Promise<string> {
  // typ claim(審計 S1-2):access/refresh/id 各自標記,驗證時檢查防止 refresh token 當 access 用
  return signJwt({ ...payload, typ: "access" }, ACCESS_TOKEN_TTL);
}

export async function createRefreshToken(payload: { sub: string }): Promise<string> {
  return signJwt({ ...payload, typ: "refresh" }, REFRESH_TOKEN_TTL);
}

export async function createIdToken(payload: {
  sub: string;
  email: string;
  displayName?: string | null;
  emailVerified: boolean;
}): Promise<string> {
  return signJwt(
    {
      ...payload,
      typ: "id",
      iss: env.BASE_URL,
      aud: env.BASE_URL,
    },
    ID_TOKEN_TTL
  );
}

async function verifyJwt(token: string, expectedTyp: "access" | "refresh" | "id"): Promise<JWTPayload> {
  // 只接受 RS256:HS256 對稱驗證已移除(docker-compose/.env.example 的 JWT_SECRET 是公開已知值,
  // 保留 HS256 fallback = 任何人可偽造合法 token;審計 PR-3)
  const { payload } = await jwtVerify(
    token,
    async (header) => {
      if (header.alg === "RS256") {
        const { publicKey } = await getKeyPair();
        return publicKey;
      }
      throw new Error(`Unsupported JWT alg: ${header.alg}`);
    },
    {
      clockTolerance: 60,
    }
  );
  // 審計 S1-2:token type 檢查 — 防止 refresh token(7 天)被當 access token(15 分鐘)使用
  if (payload.typ !== expectedTyp) {
    throw new Error(`JWT typ mismatch: expected ${expectedTyp}, got ${payload.typ}`);
  }
  return payload;
}

export async function verifyAccessToken(token: string): Promise<JWTPayload> {
  return verifyJwt(token, "access");
}

export async function verifyRefreshToken(token: string): Promise<JWTPayload> {
  return verifyJwt(token, "refresh");
}

export async function verifyIdToken(token: string): Promise<JWTPayload> {
  return verifyJwt(token, "id");
}

// ─────────────────────────────────────────────────────────────
// JWKS export(給 /.well-known/jwks.json 用)
//   對外只暴露公鑰,讓 atlas 等 RS consumer 拿來驗 token
// ─────────────────────────────────────────────────────────────
export async function getJwks(): Promise<{ keys: JWK[] }> {
  const { privateKey, kid } = await getKeyPair();
  const jwk = await exportJWK(privateKey);
  const publicJwk: JWK = {
    kty: jwk.kty,
    n: jwk.n,
    e: jwk.e,
    alg: "RS256",
    use: "sig",
    kid,
  };
  return { keys: [publicJwk] };
}

// ─────────────────────────────────────────────────────────────
// Token hashing (DB session storage)
// ─────────────────────────────────────────────────────────────
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
