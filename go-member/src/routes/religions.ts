import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { religionService } from "../services/religion.service";
import { authenticate } from "../middleware/authenticate";
import { requireAdmin } from "../middleware/admin";
import { Errors, zodValidationError } from "../utils/errors";

const createReligionSchema = z.object({
  name: z.string().min(1, "名稱不能為空").max(50, "名稱太長"),
  displayName: z.string().min(1, "顯示名稱不能為空").max(100, "顯示名稱太長"),
  description: z.string().optional(),
  sortOrder: z.number().int().min(0).optional(),
});

const updateReligionSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  description: z.string().optional(),
  sortOrder: z.number().int().min(0).optional(),
  isActive: z.boolean().optional(),
});

export default async function religionRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  fastify.addHook("preHandler", authenticate);
  fastify.addHook("preHandler", requireAdmin);

  fastify.get("/", async () => {
    const religions = await religionService.listAll();
    return { religions };
  });

  fastify.post("/", async (request) => {
    const result = createReligionSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const religion = await religionService.create(result.data);
    return religion;
  });

  fastify.get("/:name", async (request) => {
    const { name } = request.params as { name: string };
    const religion = await religionService.getByName(name);
    if (!religion) {
      throw Errors.userNotFound();
    }
    return religion;
  });

  fastify.patch("/:name", async (request) => {
    const { name } = request.params as { name: string };

    const result = updateReligionSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const religion = await religionService.getByName(name);
    if (!religion) {
      throw Errors.userNotFound();
    }

    const updated = await religionService.update(religion.id, result.data);
    return updated;
  });

  fastify.delete("/:name", async (request) => {
    const { name } = request.params as { name: string };
    const religion = await religionService.getByName(name);
    if (!religion) {
      throw Errors.userNotFound();
    }
    return religionService.delete(religion.id);
  });
}
