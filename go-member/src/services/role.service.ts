import { db } from "../db/index";
import { roles } from "../db/schema";
import { eq, desc } from "drizzle-orm";
import { Errors } from "../utils/errors";

export class RoleService {
  async list() {
    return db.select().from(roles).orderBy(desc(roles.createdAt));
  }

  async getById(id: string) {
    const result = await db.select().from(roles).where(eq(roles.id, id)).limit(1);
    return result[0];
  }

  async getByName(name: string) {
    const result = await db.select().from(roles).where(eq(roles.name, name)).limit(1);
    return result[0];
  }

  async create(data: {
    name: string;
    displayName: string;
    description?: string;
    permissions?: string[];
  }) {
    const existing = await this.getByName(data.name);
    if (existing) {
      throw Errors.emailAlreadyExists();
    }

    const result = await db.insert(roles).values({
      name: data.name,
      displayName: data.displayName,
      description: data.description || null,
      permissions: data.permissions || [],
    }).returning();

    return result[0];
  }

  async update(id: string, data: {
    displayName?: string;
    description?: string;
    permissions?: string[];
  }) {
    const role = await this.getById(id);
    if (!role) {
      throw Errors.userNotFound();
    }

    if (role.isSystem) {
      throw Errors.forbidden();
    }

    const result = await db.update(roles)
      .set({
        ...data,
        updatedAt: new Date(),
      })
      .where(eq(roles.id, id))
      .returning();

    return result[0];
  }

  async delete(id: string) {
    const role = await this.getById(id);
    if (!role) {
      throw Errors.userNotFound();
    }

    if (role.isSystem) {
      throw Errors.forbidden();
    }

    await db.delete(roles).where(eq(roles.id, id));
    return { message: "角色已刪除" };
  }
}

export const roleService = new RoleService();
