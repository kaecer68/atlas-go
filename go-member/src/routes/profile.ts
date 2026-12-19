import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { userService } from "../services/user.service";
import { zodValidationError } from "../utils/errors";
import { authenticate } from "../middleware/authenticate";

const updateProfileSchema = z.object({
  displayName: z.string().min(1, "顯示名稱不能為空").max(100, "顯示名稱太長").optional(),
  avatarUrl: z.string().url("頭像 URL 格式無效").optional(),
  locale: z.string().max(10).optional(),
  timezone: z.string().max(50).optional(),
  personaWeights: z.record(z.number()).optional().nullable(),
  tonePreferences: z.record(z.any()).optional().nullable(),
  blockedStyles: z.array(z.string()).optional().nullable(),
});

export default async function profileRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  fastify.addHook("preHandler", authenticate);

  fastify.get("/", async (request) => {
    const userId = (request as any).user.userId;
    return userService.getProfile(userId);
  });

  fastify.patch("/", async (request) => {
    const userId = (request as any).user.userId;

    const result = updateProfileSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    return userService.updateProfile(userId, result.data);
  });
}
