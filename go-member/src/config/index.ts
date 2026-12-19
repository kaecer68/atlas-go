import { config } from "dotenv";
import { z } from "zod";

config();

const envSchema = z.object({
  // NODE_ENV 無預設值:缺省即啟動失敗(fail closed),避免誤以 development 部署。
  NODE_ENV: z.enum(["development", "production", "test"]),
  // 開發後門(mock OAuth / mock-complete)需顯式開啟;production 不應設定。
  ENABLE_DEV_MOCKS: z.string().optional(),
  // 內部端點(X-Internal-Key)共用的服務間 API key;production 必設(審計 PR-5)
  INTERNAL_API_KEY: z.string().min(16, "INTERNAL_API_KEY 至少 16 字元").optional(),
  // 內網無 TLS 環境允許 insecure gRPC(需配 INTERNAL_API_KEY;禁止對公網暴露)
  GRPC_ALLOW_INSECURE: z.string().optional(),
  // 反向代理(nginx/cloudflare)後取真實 IP;預設關閉(無代理時開 = X-Forwarded-For 可偽造)
  TRUST_PROXY: z.string().optional(),
  PORT: z.string().default("8093").transform(Number),
  GRPC_PORT: z.string().default("50058").transform(Number),
  GRPC_TLS_CERT: z.string().optional(),
  GRPC_TLS_KEY: z.string().optional(),
  BASE_URL: z.string().default("http://localhost:8093"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.string().default("587").transform(Number),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  EMAIL_FROM: z.string().default("Goluck <noreply@goluck.com>"),
  // 既有 HS256 secret(保留向後相容,但 RS256 升級後不再用於簽 token)
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  // Email 白名單(測試階段控管申請) — 逗號分隔 email list
  // 留空 = 不限制;設定 = 只有名單內 email 可申請
  APPROVED_EMAILS: z.string().optional(),
  // 新增 RS256 私鑰路徑(dev mode 可省略,自動生成 ephemeral keypair)
  JWT_PRIVATE_KEY_PATH: z.string().optional(),
  // 或直接 inline 私鑰(PEM)
  JWT_PRIVATE_KEY: z.string().optional(),
  ALLOWED_ORIGINS: z.string().default("http://localhost:3000"),
  OAUTH_CLIENTS: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  LINE_CLIENT_ID: z.string().optional(),
  LINE_CLIENT_SECRET: z.string().optional(),
  // Discord OAuth2 (Phase 0 平台綁定)
  DISCORD_CLIENT_ID: z.string().optional(),
  DISCORD_CLIENT_SECRET: z.string().optional(),
  // 藍新 NewebPay(第二階段: NEWEBPAY_ENABLED=true 啟用)
  NEWEBPAY_ENABLED: z.string().optional(),
  NEWEBPAY_MERCHANT_ID: z.string().optional(),
  NEWEBPAY_HASH_KEY: z.string().optional(),
  NEWEBPAY_HASH_IV: z.string().optional(),
  NEWEBPAY_GATEWAY: z.string().optional(),
  // ── 品牌 logo 上傳目錄(Track B;default = <cwd>/uploads/logos,production 可覆寫) ──
  LOGO_UPLOAD_DIR: z.string().optional(),
  // 人工對帳收款資訊(第一階段;業主之後填實際)
  BANK_ACCOUNT: z.string().optional(),
  LINE_PAY_ID: z.string().optional(),
  JKOPAY_ID: z.string().optional(),
  // ── Telegram VIP 私人頻道(pro/platinum 權益;docs/vip-room.md) ──
  // 與 hermes ~/.hermes/.env 同值(目前唯一可用 bot: Atlas-Go @hermes_zvbm4z6vpz3y2fc6_bot)。
  // 沒設 = VIP room 功能 graceful disabled(僅記錄 pending,不崩潰)。
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  // VIP 房專用 bot（2026-09-22 角色分離）：未設 = 沿用 TELEGRAM_BOT_TOKEN（公開服務窗口）
  VIP_TELEGRAM_BOT_TOKEN: z.string().optional(),
  // Telegram Bot API base(測試/代理可覆寫)
  TELEGRAM_API_BASE: z.string().default("https://api.telegram.org"),
  // ── Discord VIP 私人頻道(2026-08-20 業主指示雙平台) ──
  // 與 hermes ~/.hermes/.env 同值(ATLAS-GO bot)。
  // 沒設 = Discord VIP room 功能 graceful disabled(僅記錄 pending,不崩潰)。
  DISCORD_BOT_TOKEN: z.string().optional(),
  // Discord REST API base(測試/代理可覆寫;預設 v10)
  DISCORD_API_BASE: z.string().default("https://discord.com/api/v10"),
  // VIP 頻道標題前綴(後接 user 名稱/email)
  VIP_ROOM_CHANNEL_TITLE_PREFIX: z.string().default("VIP 私人頻道"),
  // VIP 頻道 invite link 有效天數(預設 30 天,會員續費時 refresh)
  VIP_ROOM_INVITE_TTL_DAYS: z.string().default("30").transform(Number),
  // ── MTProto 全自動建群(A1;業主帳號 user session,免預建群組池) ──
  // 資料: 業主提供 (TG_API_ID / TG_API_HASH / TG_SESSION_PHONE, .env gitignored)
  // 登入後 session 字串存 TG_SESSION_STRING(勿 commit);TG_LOGIN_CODE 為一次性驗證碼輸入。
  TG_API_ID: z.string().optional(),
  TG_API_HASH: z.string().optional(),
  TG_SESSION_PHONE: z.string().optional(),
  TG_SESSION_STRING: z.string().optional(),
  // 一次性 Telegram 登入驗證碼(agent 向業主要 code 後填入重跑;用完建議清空)
  TG_LOGIN_CODE: z.string().optional(),
  // 要加入 VIP 群的 bot username(去 @;沒設 = 由 TELEGRAM_BOT_TOKEN getMe 推導)
  TG_BOT_USERNAME: z.string().optional(),
  // 建群節流:兩次建群最小間隔(ms;Telegram 風控,預設 10s)
  VIP_ROOM_MT_PROTO_INTERVAL_MS: z.string().default("10000").transform(Number),
  // 池空自動補建開關(A1;false = 維持 A2 人工預建池 pending)
  VIP_ROOM_AUTO_PROVISION_ENABLED: z.string().default("true"),
  // ── atlas 資料通道 key 管理(issue #1776 Phase 2)──────────────────
  // admin「資料通道 Keys」面板經由 member 後端代理打 atlas 的
  // /api/admin/channel-keys。三個值都只在 server 端使用,絕不進瀏覽器。
  ATLAS_API_BASE: z.string().default("https://atlas.goluck.uk"),
  // atlas service 認證(atlas 的 AuthMiddleware 非 GET 也必查;prod 兩站都設)
  ATLAS_API_KEY: z.string().optional(),
  // atlas admin 認證(atlas RequireAdmin 的 X-Admin-Key);未設 = 面板 503
  ATLAS_ADMIN_KEY: z.string().optional(),
});

export const env = envSchema.parse(process.env);

/**
 * 開發後門總開關:ENABLE_DEV_MOCKS=true 才啟用 mock OAuth / mock-complete。
 * 讀 process.env(非 env 物件)以便測試可動態切換;dotenv 已於 config() 載入 .env。
 */
export function isDevMocksEnabled(): boolean {
  return process.env.ENABLE_DEV_MOCKS === "true";
}
