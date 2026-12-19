import * as crypto from "crypto";
import { db } from "../db/index";
import { orders, users } from "../db/schema";
import { eq } from "drizzle-orm";
import { Errors } from "../utils/errors";
import { env } from "../config";
import { settingsService } from "./settings.service";
import { isVipTier, triggerVipRoomProvisioning } from "./vip-room.service";

// ─────────────────────────────────────────────────────────────
// 金流:第一階段 = 人工對帳(LINE Pay / 街口 / 銀行轉帳)
//       第二階段 = 藍新 NewebPay(需商店審查,config 開關 NEWEBPAY_ENABLED)
// ─────────────────────────────────────────────────────────────

// tier → 月費(NTD,與 seed 定價一致)
export const TIER_PRICE: Record<string, number> = { free: 0, basic: 300, pro: 600, platinum: 1200 };
// MCP 接入分級 add-on(差額制;僅 platinum 可選購)
//   basic(入門)=0(含在 platinum) / advanced(進階)=+1800 / premium(重量)=+3300
export const MCP_ADDON_PRICE: Record<string, number> = { none: 0, basic: 0, advanced: 1800, premium: 3300 };
// 年繳:10 個月費用 = 年省 2 個月
// 季繳:3 個月費用(無折扣)
// 週期天數(applyPaidTier/到期日疊加共用 SSOT)
export const CYCLE_DAYS: Record<string, number> = { monthly: 30, quarterly: 90, yearly: 365 };

// 計費週期(orders.cycle 為 varchar(20),此型別為 TS/API 層白名單)
export type BillingCycle = "monthly" | "quarterly" | "yearly";

// 收款方式
export type PaymentMethod = "bank_transfer" | "line_pay" | "jkopay";
export const PAYMENT_METHODS: PaymentMethod[] = ["bank_transfer", "line_pay", "jkopay"];

// 收款指引(placeholder,業主之後填實際帳戶)
export async function getPaymentInstructions(method: PaymentMethod): Promise<{
  method: PaymentMethod;
  label: string;
  instructions: string;
}> {
  const s = await settingsService.getAll();
  switch (method) {
    case "line_pay":
      return {
        method,
        label: "LINE Pay",
        instructions: s.line_pay_id
          ? `LINE Pay 轉帳至: ${s.line_pay_id}`
          : "LINE Pay 轉帳(收款 ID 待公布)",
      };
    case "jkopay":
      return {
        method,
        label: "街口支付",
        instructions: s.jkopay_id
          ? `街口支付轉帳至: ${s.jkopay_id}`
          : "街口支付轉帳(收款 ID 待公布)",
      };
    case "bank_transfer":
    default:
      return {
        method,
        label: "銀行轉帳",
        instructions: s.bank_account
          ? `銀行轉帳至: ${s.bank_account}`
          : "銀行轉帳(帳戶待公布)",
      };
  }
}

// 計算訂單金額(差額制,依 mcpPlan add-on + 週期)
//   monthly   = TIER_PRICE[tier] + MCP_ADDON_PRICE[mcpPlan]
//   quarterly = (base + addon) * 3(季付 3 個月費用,無折扣)
//   yearly    = (base + addon) * 年繳倍率(SSOT: 年贊助 10 個月費用 = 年省 2 個月)
export async function calculateAmount(
  tier: string,
  mcpPlan: string = "none",
  cycle: BillingCycle = "monthly"
): Promise<number> {
  // MCP 分級僅 platinum 可選購
  if (mcpPlan !== "none" && tier !== "platinum") {
    throw Errors.validation("MCP 分級僅 platinum 及以上可選購", "mcpPlan");
  }
  const base = TIER_PRICE[tier];
  if (base === undefined || base <= 0) {
    throw Errors.validation(`不支援的會員等級: ${tier}`);
  }
  const addon = MCP_ADDON_PRICE[mcpPlan];
  if (addon === undefined) {
    throw Errors.validation(`不支援的 MCP 分級: ${mcpPlan}`);
  }
  const monthlyTotal = base + addon;
  if (cycle === "quarterly") return monthlyTotal * 3; // 季付:3 個月費用(不走 yearly multiplier)
  if (cycle !== "yearly") return monthlyTotal;
  const multiplier = await settingsService.getYearlyMultiplier();
  return monthlyTotal * multiplier;
}

// ─────────────────────────────────────────────────────────────
// 藍新 NewebPay(第二階段;NEWEBPAY_ENABLED=true 才啟用)
// ─────────────────────────────────────────────────────────────
export const NEWEBPAY_GATEWAY_TEST = "https://ccore.newebpay.com/MPG/mpg_gateway";
export const NEWEBPAY_GATEWAY_PROD = "https://core.newebpay.com/MPG/mpg_gateway";

/** NewebPay 是否啟用(第二階段:NEWEBPAY_ENABLED=true + 有 HashKey/IV) */
export function isNewebPayEnabled(): boolean {
  return env.NEWEBPAY_ENABLED === "true" && !!env.NEWEBPAY_HASH_KEY && !!env.NEWEBPAY_HASH_IV;
}

function getNewebPayConfig() {
  return {
    merchantId: env.NEWEBPAY_MERCHANT_ID || "MS151253102",
    hashKey: env.NEWEBPAY_HASH_KEY || "",
    hashIv: env.NEWEBPAY_HASH_IV || "",
    gateway: env.NEWEBPAY_GATEWAY || NEWEBPAY_GATEWAY_TEST,
  };
}

function aesEncrypt(plain: string, key: string, iv: string): string {
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  let encrypted = cipher.update(plain, "utf8", "hex");
  encrypted += cipher.final("hex");
  return encrypted;
}

function aesDecrypt(encrypted: string, key: string, iv: string): string {
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  let decrypted = decipher.update(encrypted, "hex", "utf8");
  decrypted += decipher.final("utf8");
  return decrypted;
}

export function computeTradeSha(hashKey: string, tradeInfo: string, hashIv: string): string {
  const sha = crypto.createHash("sha256");
  sha.update(`${hashKey}&${tradeInfo}&${hashIv}`);
  return sha.digest("hex").toUpperCase();
}

export function buildMpgForm(
  order: { merchantOrderNo: string; amount: number; itemDesc: string; email: string; timestamp: number }
): { gateway: string; merchantId: string; tradeInfo: string; tradeSha: string; version: string } {
  const { merchantId, hashKey, hashIv, gateway } = getNewebPayConfig();
  const payload = {
    MerchantID: merchantId,
    RespondType: "JSON",
    TimeStamp: order.timestamp,
    Version: "1.6",
    MerchantOrderNo: order.merchantOrderNo,
    Amt: order.amount,
    ItemDesc: order.itemDesc,
    Email: order.email,
    LoginType: 0,
    NotifyURL: `${env.BASE_URL}/api/v1/payments/newebpay-notify`,
    ReturnURL: `${env.BASE_URL}/api/v1/payments/newebpay-return`,
    ClientBackURL: `${env.BASE_URL}/dashboard`,
    TradeLimit: 300,
  };
  const tradeInfo = aesEncrypt(JSON.stringify(payload), hashKey, hashIv);
  const tradeSha = computeTradeSha(hashKey, tradeInfo, hashIv);
  return { gateway, merchantId, tradeInfo, tradeSha, version: "1.6" };
}

export function verifyNotify(
  body: { merchantId: string; tradeInfo: string; tradeSha: string }
): Record<string, unknown> {
  const { hashKey, hashIv } = getNewebPayConfig();
  const expectedSha = computeTradeSha(hashKey, body.tradeInfo, hashIv);
  if (expectedSha !== body.tradeSha.toUpperCase()) {
    throw Errors.validation("NewebPay 簽章驗證失敗");
  }
  const decrypted = aesDecrypt(body.tradeInfo, hashKey, hashIv);
  return JSON.parse(decrypted);
}

// ─────────────────────────────────────────────────────────────
// 付款成功 → 更新用戶 membershipTier + mcpPlan + membershipExpiresAt/mcpExpiresAt
// 支援週期: monthly(+30天) / quarterly(+90天) / yearly(+365天)
// MCP add-on 到期日同 membership,疊加(續費不中斷);mcp 到期 → 清空
// ─────────────────────────────────────────────────────────────
export async function applyPaidTier(
  userId: string,
  tier: string,
  paidAt: Date,
  cycle: BillingCycle = "monthly",
  mcpPlan: string = "none"
): Promise<void> {
  const user = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user[0]) {
    throw Errors.userNotFound();
  }

  // 從現有到期日疊加(續費不中斷);無到期日 → 從現在起
  const base = user[0].membershipExpiresAt && user[0].membershipExpiresAt > paidAt
    ? user[0].membershipExpiresAt
    : paidAt;
  const days = CYCLE_DAYS[cycle] || 30;
  const expiresAt = new Date(base);
  expiresAt.setDate(expiresAt.getDate() + days);

  // mcp add-on 到期日:疊加同長度週期
  const mcpBase = mcpPlan !== "none" && user[0].mcpExpiresAt && user[0].mcpExpiresAt > paidAt
    ? user[0].mcpExpiresAt
    : paidAt;
  const mcpExpiresAt = new Date(mcpBase);
  mcpExpiresAt.setDate(mcpExpiresAt.getDate() + days);

  await db.update(users).set({
    membershipTier: tier as any,
    membershipExpiresAt: expiresAt,
    mcpPlan: mcpPlan,
    mcpExpiresAt: mcpPlan !== "none" ? mcpExpiresAt : null,
    // 付款後清除 trial(轉正式付費)
    trialEndsAt: null,
    updatedAt: new Date(),
  }).where(eq(users.id, userId));

  // ── VIP room 觸發: tier 升 pro/platinum → 非同步建立 Telegram 私人頻道 + 通知 ──
  // (fire-and-forget,失敗不影響付款主流程;缺 token/綁定會記 pending 可重試)
  if (isVipTier(tier)) {
    // 不 await:付款流程不阻塞;錯誤已在 trigger 內 catch + log
    void triggerVipRoomProvisioning(userId);
  }
}

export function generateMerchantOrderNo(): string {
  const ts = Date.now().toString();
  const rand = crypto.randomBytes(4).toString("hex");
  return `${ts}${rand}`.slice(0, 30);
}

// ─────────────────────────────────────────────────────────────
// Service facade(給 routes 用)
// ─────────────────────────────────────────────────────────────
export class PaymentService {
  isNewebPayEnabled = isNewebPayEnabled;
  buildMpgForm = buildMpgForm;
  verifyNotify = verifyNotify;
  applyPaidTier = applyPaidTier;
  generateMerchantOrderNo = generateMerchantOrderNo;
  getPaymentInstructions = getPaymentInstructions;

  /** 建立付款訂單(人工對帳:pending, 附收款指引) */
  async createOrder(
    userId: string,
    tier: string,
    cycle: BillingCycle,
    paymentMethod: PaymentMethod,
    mcpPlan: string = "none"
  ): Promise<typeof orders.$inferSelect> {
    const amount = await calculateAmount(tier, mcpPlan, cycle);

    const result = await db.insert(orders).values({
      userId,
      tier: tier as any,
      mcpPlan,
      amount,
      cycle,
      paymentMethod,
      merchantOrderNo: generateMerchantOrderNo(),
      status: "pending",
    }).returning();

    return result[0];
  }
}

export const paymentService = new PaymentService();
