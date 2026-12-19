import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { z } from "zod";
import { roleService } from "../services/role.service";
import { authenticate } from "../middleware/authenticate";
import { requireAdmin } from "../middleware/admin";
import { Errors, zodValidationError } from "../utils/errors";

const createRoleSchema = z.object({
  name: z.string().min(1, "角色名稱不能為空").max(50, "角色名稱太長"),
  displayName: z.string().min(1, "顯示名稱不能為空").max(100, "顯示名稱太長"),
  description: z.string().optional(),
  permissions: z.array(z.string()).optional(),
});

const updateRoleSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  description: z.string().optional(),
  permissions: z.array(z.string()).optional(),
});

export default async function roleRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  fastify.addHook("preHandler", authenticate);
  fastify.addHook("preHandler", requireAdmin);

  fastify.get("/", async () => {
    const roles = await roleService.list();
    return { roles };
  });

  fastify.post("/", async (request) => {
    const result = createRoleSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const role = await roleService.create(result.data);
    return role;
  });

  fastify.get("/:id", async (request) => {
    const { id } = request.params as { id: string };
    const role = await roleService.getById(id);
    if (!role) {
      throw Errors.userNotFound();
    }
    return role;
  });

  fastify.patch("/:id", async (request) => {
    const { id } = request.params as { id: string };

    const result = updateRoleSchema.safeParse(request.body);
    if (!result.success) {
      throw zodValidationError(result.error);
    }

    const role = await roleService.update(id, result.data);
    return role;
  });

  fastify.delete("/:id", async (request) => {
    const { id } = request.params as { id: string };
    return roleService.delete(id);
  });
}
