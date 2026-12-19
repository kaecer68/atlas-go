import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { membershipTierService } from "../services/membership-tier.service";
import { authenticate } from "../middleware/authenticate";
import { requireAdmin } from "../middleware/admin";
import { Errors, zodValidationError } from "../utils/errors";

const createTierSchema = z.object({
  tierId: z.string().min(1, "等級 ID 不能為空").max(50, "等級 ID 太長"),
  name: z.string().min(1, "等級名稱不能為空").max(100, "等級名稱太長"),
  description: z.string().optional(),
  discount: z.number().int().min(0).max(100).optional(),
  discountDescription: z.string().optional(),
  commissionRate: z.number().int().min(0).max(100).optional(),
  commissionDescription: z.string().optional(),
  sortOrder: z.number().int().min(0).optional(),
});

const updateTierSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  description: z.string().optional(),
  discount: z.number().int().min(0).max(100).optional(),
  discountDescription: z.string().optional(),
  commissionRate: z.number().int().min(0).max(100).optional(),
  commissionDescription: z.string().optional(),
  sortOrder: z.number().int().min(0).optional(),
  isActive: z.boolean().optional(),
});

export default async function membershipTierRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  fastify.addHook("preHandler", authenticate);
  fastify.addHook("preHandler", requireAdmin);

  fastify.get("/", async () => {
    const tiers = await membershipTierService.listAll();
    return { tiers };
  });

  fastify.post("/", async (request) => {
    const result = createTierSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const tier = await membershipTierService.create(result.data);
    return tier;
  });

  fastify.get("/:tierId", async (request) => {
    const { tierId } = request.params as { tierId: string };
    const tier = await membershipTierService.getByTierId(tierId);
    if (!tier) {
      throw Errors.userNotFound();
    }
    return tier;
  });

  fastify.patch("/:tierId", async (request) => {
    const { tierId } = request.params as { tierId: string };

    const result = updateTierSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const tier = await membershipTierService.getByTierId(tierId);
    if (!tier) {
      throw Errors.userNotFound();
    }

    const updated = await membershipTierService.update(tier.id, result.data);
    return updated;
  });

  fastify.delete("/:tierId", async (request) => {
    const { tierId } = request.params as { tierId: string };
    const tier = await membershipTierService.getByTierId(tierId);
    if (!tier) {
      throw Errors.userNotFound();
    }
    return membershipTierService.delete(tier.id);
  });
}
