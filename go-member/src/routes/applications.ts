import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { applicationService } from "../services/application.service";
import { zodValidationError } from "../utils/errors";
import { makeEmailRateLimit } from "../middleware/rate-limit";

// 公開申請 schema(不需登入)
// 欄位精簡:email / password / 顯示名稱為必填,phone / gender 選填
// 移除 organization / useCase / applicationText — 改為內部決策,申請者不用填
const applicationSchema = z.object({
  email: z.string().email("電子郵件格式無效"),
  // 審計 S1-7:與前端提示一致 — 至少 8 字元且含字母與數字
  password: z
    .string()
    .min(8, "密碼長度至少 8 個字元")
    .regex(/[a-zA-Z]/, "密碼需包含英文字母")
    .regex(/[0-9]/, "密碼需包含數字"),
  name: z.string().min(1, "請填寫顯示名稱").max(100),
  // 選填欄位
  phone: z.string().max(20, "電話號碼過長").optional(),
  gender: z.enum(["male", "female", "other", "prefer_not_to_say"]).optional(),
});

export default async function applicationRoutes(
  fastify: FastifyInstance,
  _opts: FastifyPluginOptions
) {
  // POST /api/v1/applications — 公開申請(審計 P2-1:per-email 5/小時防枚舉/濫發)
  fastify.post("/", { preHandler: [makeEmailRateLimit("apply", 5, 3600)] }, async (request, reply) => {
    const result = applicationSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const response = await applicationService.submit(result.data);
    reply.status(201);
    return response;
  });
}
