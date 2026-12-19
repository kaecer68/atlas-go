import { db } from "../db/index";
import { membershipTiers } from "../db/schema";
import { eq, asc } from "drizzle-orm";
import { Errors } from "../utils/errors";

export class MembershipTierService {
  async list() {
    return db.select().from(membershipTiers).where(eq(membershipTiers.isActive, true)).orderBy(asc(membershipTiers.sortOrder));
  }

  async listAll() {
    return db.select().from(membershipTiers).orderBy(asc(membershipTiers.sortOrder));
  }

  async getById(id: string) {
    const result = await db.select().from(membershipTiers).where(eq(membershipTiers.id, id)).limit(1);
    return result[0];
  }

  async getByTierId(tierId: string) {
    const result = await db.select().from(membershipTiers).where(eq(membershipTiers.tierId, tierId)).limit(1);
    return result[0];
  }

  async create(data: {
    tierId: string;
    name: string;
    description?: string;
    discount?: number;
    discountDescription?: string;
    commissionRate?: number;
    commissionDescription?: string;
    price?: number; // 月費定價(NTD)
    sortOrder?: number;
  }) {
    const existing = await this.getByTierId(data.tierId);
    if (existing) {
      throw Errors.validation("該等級 ID 已存在");
    }

    const result = await db.insert(membershipTiers).values({
      tierId: data.tierId,
      name: data.name,
      description: data.description || null,
      discount: data.discount || 0,
      discountDescription: data.discountDescription || null,
      commissionRate: data.commissionRate || 0,
      commissionDescription: data.commissionDescription || null,
      price: data.price || 0,
      sortOrder: data.sortOrder || 0,
    }).returning();

    return result[0];
  }

  async update(id: string, data: {
    name?: string;
    description?: string;
    discount?: number;
    discountDescription?: string;
    commissionRate?: number;
    commissionDescription?: string;
    sortOrder?: number;
    isActive?: boolean;
  }) {
    const tier = await this.getById(id);
    if (!tier) {
      throw Errors.userNotFound();
    }

    const result = await db.update(membershipTiers)
      .set({
        ...data,
        updatedAt: new Date(),
      })
      .where(eq(membershipTiers.id, id))
      .returning();

    return result[0];
  }

  async delete(id: string) {
    const tier = await this.getById(id);
    if (!tier) {
      throw Errors.userNotFound();
    }

    await db.delete(membershipTiers).where(eq(membershipTiers.id, id));
    return { message: "會員等級已刪除" };
  }
}

export const membershipTierService = new MembershipTierService();
