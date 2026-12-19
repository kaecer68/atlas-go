import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import {
  paymentService, applyPaidTier, isNewebPayEnabled,
  PAYMENT_METHODS, getPaymentInstructions, CYCLE_DAYS,
} from "../services/payment.service";
import { settingsService } from "../services/settings.service";
import { db } from "../db/index";
import { orders } from "../db/schema";
import { eq, and } from "drizzle-orm";
import { authenticate } from "../middleware/authenticate";
import { Errors, zodValidationError } from "../utils/errors";
import { isDevMocksEnabled } from "../config/index";

const checkoutSchema = z.object({
  tier: z.enum(["basic", "pro", "platinum"]), // 只能買付費 tier
  mcpPlan: z.enum(["none", "basic", "advanced", "premium"]).default("none"), // MCP add-on(僅 platinum)
  cycle: z.enum(["monthly", "quarterly", "yearly"]).default("monthly"),
  paymentMethod: z.enum(["bank_transfer", "line_pay", "jkopay"]).default("bank_transfer"),
});

export default async function paymentRoutes(
  fastify: FastifyInstance,
  _opts: FastifyPluginOptions
) {
  // payments 路由需登入(除了 NewebPay 回調)
  fastify.addHook("preHandler", async (request, reply) => {
    if (request.url.includes("/newebpay-notify") || request.url.includes("/newebpay-return")) {
      return;
    }
    await authenticate(request, reply);
  });

  // ─── POST /api/v1/payments/checkout — 建立訂單(人工對帳模式) ───
  fastify.post("/checkout", async (request) => {
    const result = checkoutSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }
    const userId = (request as { user?: { userId?: string } }).user?.userId;
    if (!userId) {
      throw Errors.forbidden();
    }
    const { tier, mcpPlan, cycle, paymentMethod } = result.data;

    // 建立訂單(pending,含週期/收款方式)
    const order = await paymentService.createOrder(userId, tier, cycle, paymentMethod, mcpPlan);

    // 第二階段:NewebPay 啟用時走 gateway
    if (isNewebPayEnabled()) {
      const form = paymentService.buildMpgForm({
        merchantOrderNo: order.merchantOrderNo,
        amount: order.amount,
        itemDesc: `${tier}${mcpPlan !== "none" ? `+${mcpPlan} MCP` : ""} ${{ monthly: "月", quarterly: "季", yearly: "年" }[cycle]}費`,
        email: (request as any).user?.email || "",
        timestamp: Math.floor(Date.now() / 1000),
      });
      return { mode: "newebpay", orderId: order.id, ...form };
    }

    // 第一階段:人工對帳 — 回傳收款指引(從 settings 讀)
    const instructions = await getPaymentInstructions(paymentMethod);
    const support = await settingsService.getAll();
    return {
      mode: "manual",
      orderId: order.id,
      merchantOrderNo: order.merchantOrderNo,
      tier: order.tier,
      mcpPlan: order.mcpPlan,
      cycle: order.cycle,
      amount: order.amount,
      paymentMethod: order.paymentMethod,
      ...instructions,
      support: {
        lineId: support.support_line_id,
        email: support.support_email,
        studio: support.studio_name,
      },
      message: `請依指引完成付款,付款後我們會人工確認並開通 ${tier} 權限(1-3 個工作天)`,
    };
  });

  // ─── GET /api/v1/payments/support — 客服聯絡資訊(support_line_id + support_email + studio_name) ───
  fastify.get("/support", async () => {
    const s = await settingsService.getAll();
    return {
      lineId: s.support_line_id,
      email: s.support_email,
      studio: s.studio_name,
    };
  });

  // ─── GET /api/v1/payments/instructions — 查收款指引(供 dashboard 顯示) ───
  fastify.get("/instructions", async (request) => {
    const { method } = request.query as { method?: string };
    const m = (PAYMENT_METHODS as string[]).includes(method || "")
      ? (method as "bank_transfer" | "line_pay" | "jkopay")
      : "bank_transfer";
    return getPaymentInstructions(m); // async ok
  });

  // ─── GET /api/v1/payments/orders — 我的訂單歷史 ───
  fastify.get("/orders", async (request) => {
    const userId = (request as { user?: { userId?: string } }).user?.userId;
    if (!userId) {
      throw Errors.forbidden();
    }
    const list = await db
      .select()
      .from(orders)
      .where(eq(orders.userId, userId))
      .orderBy(orders.createdAt);
    return { orders: list };
  });

  // ─── POST /api/v1/payments/newebpay-notify — 藍新回調(第二階段) ───
  fastify.post("/newebpay-notify", async (request, reply) => {
    const body = request.body as {
      Status?: string; MerchantID?: string; TradeInfo?: string; TradeSha?: string;
    };
    if (!body.TradeInfo || !body.TradeSha) {
      throw Errors.validation("缺少 TradeInfo/TradeSha");
    }
    let tradeInfo;
    try {
      tradeInfo = paymentService.verifyNotify({
        merchantId: body.MerchantID || "", tradeInfo: body.TradeInfo, tradeSha: body.TradeSha,
      });
    } catch {
      return reply.status(400).send("Bad signature");
    }
    const merchantOrderNo = String(tradeInfo.MerchantOrderNo || "");
    const respondCode = String(tradeInfo.RespondCode || "");
    const tradeNo = String(tradeInfo.TradeNo || "");
    const paidAmt = Number(tradeInfo.Amt);
    const order = await db.select().from(orders).where(eq(orders.merchantOrderNo, merchantOrderNo)).limit(1);
    if (!order[0]) return reply.status(404).send("Order not found");

    // 審計 P2-7:金額與訂單不符 → 拒絕(簽章正確但內容被竄改/對錯帳的防護)
    if (respondCode === "00" && paidAmt !== order[0].amount) {
      request.log.warn({ merchantOrderNo, paidAmt, expected: order[0].amount }, "newebpay notify amount mismatch");
      return reply.status(400).send("Amount mismatch");
    }

    if (respondCode === "00") {
      const paidAt = new Date();
      // 審計 P2-7:條件更新(status='pending')+ rowCount — 並發 notify 只會開通一次(防雙重疊加)
      const cycleDays = CYCLE_DAYS[order[0].cycle as string] || 30;
      const result = await db.update(orders).set({
        status: "paid", newebpayTradeNo: tradeNo, newebpayRespondCode: respondCode,
        paidAt, tierExpiresAt: new Date(paidAt.getTime() + cycleDays * 24 * 60 * 60 * 1000), updatedAt: new Date(),
      }).where(and(eq(orders.id, order[0].id), eq(orders.status, "pending")));
      if (result.rowCount === 1) {
        await applyPaidTier(order[0].userId, order[0].tier, paidAt, order[0].cycle as any, order[0].mcpPlan);
      }
    }
    return reply.send("OK");
  });

  // ─── POST /api/v1/payments/mock-complete — 測試用(需 ENABLE_DEV_MOCKS=true,第一階段保留) ───
  fastify.post("/mock-complete", async (request) => {
    // 開發後門:未顯式開啟旗標 → 視同端點不存在(fail closed,不依賴 NODE_ENV)
    if (!isDevMocksEnabled()) {
      throw Errors.userNotFound();
    }
    const body = request.body as { merchantOrderNo?: string };
    const merchantOrderNo = body?.merchantOrderNo;
    if (!merchantOrderNo) throw Errors.validation("請提供 merchantOrderNo");

    const callerUserId = (request as { user?: { userId?: string } }).user?.userId;
    const order = await db.select().from(orders).where(eq(orders.merchantOrderNo, merchantOrderNo)).limit(1);
    if (!order[0]) throw Errors.userNotFound();
    // 只能完成自己名下的訂單(防止拿別人訂單幫人開通)
    if (order[0].userId !== callerUserId) throw Errors.forbidden();
    if (order[0].status === "paid") return { message: "訂單已付款", order: order[0] };
    if (order[0].status !== "pending") throw Errors.validation(`訂單狀態為 ${order[0].status}`);

    const paidAt = new Date();
    // 審計 P2-7:條件更新 + rowCount — 並發 mock-complete 只開通一次(防雙重疊加)
    const result = await db.update(orders).set({
      status: "paid", newebpayTradeNo: `MOCK-${merchantOrderNo}`, newebpayRespondCode: "00",
      paidAt, updatedAt: new Date(),
    }).where(and(eq(orders.id, order[0].id), eq(orders.status, "pending")));
    if (result.rowCount !== 1) {
      return { message: "訂單狀態已變更,略過", order: { id: order[0].id, status: order[0].status } };
    }
    await applyPaidTier(order[0].userId, order[0].tier, paidAt, order[0].cycle as any, order[0].mcpPlan);
    return { message: "付款成功(mock),會員已開通", order: { id: order[0].id, merchantOrderNo, tier: order[0].tier, status: "paid" } };
  });
}
