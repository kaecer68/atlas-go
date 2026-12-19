import { db } from "../db/index";
import { religions } from "../db/schema";
import { eq, asc } from "drizzle-orm";
import { Errors } from "../utils/errors";

export class ReligionService {
  async list() {
    return db.select().from(religions).where(eq(religions.isActive, true)).orderBy(asc(religions.sortOrder));
  }

  async listAll() {
    return db.select().from(religions).orderBy(asc(religions.sortOrder));
  }

  async getById(id: string) {
    const result = await db.select().from(religions).where(eq(religions.id, id)).limit(1);
    return result[0];
  }

  async getByName(name: string) {
    const result = await db.select().from(religions).where(eq(religions.name, name)).limit(1);
    return result[0];
  }

  async create(data: {
    name: string;
    displayName: string;
    description?: string;
    sortOrder?: number;
  }) {
    const existing = await this.getByName(data.name);
    if (existing) {
      throw Errors.validation("該宗教信仰名稱已存在");
    }

    const result = await db.insert(religions).values({
      name: data.name,
      displayName: data.displayName,
      description: data.description || null,
      sortOrder: data.sortOrder || 0,
    }).returning();

    return result[0];
  }

  async update(id: string, data: {
    displayName?: string;
    description?: string;
    sortOrder?: number;
    isActive?: boolean;
  }) {
    const religion = await this.getById(id);
    if (!religion) {
      throw Errors.userNotFound();
    }

    const result = await db.update(religions)
      .set({
        ...data,
        updatedAt: new Date(),
      })
      .where(eq(religions.id, id))
      .returning();

    return result[0];
  }

  async delete(id: string) {
    const religion = await this.getById(id);
    if (!religion) {
      throw Errors.userNotFound();
    }

    await db.delete(religions).where(eq(religions.id, id));
    return { message: "宗教信仰已刪除" };
  }
}

export const religionService = new ReligionService();
