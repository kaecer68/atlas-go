import { eq } from "drizzle-orm";
import { db } from "../db/index";
import { oauthClients, oauthAuthorizationCodes, type OauthClient, type NewOauthClient, type NewOauthAuthorizationCode } from "../db/schema";
import { hashPassword, verifyPassword } from "../utils/crypto";

export class OAuthClientRepository {
  async findByClientId(clientId: string): Promise<OauthClient | undefined> {
    const result = await db
      .select()
      .from(oauthClients)
      .where(eq(oauthClients.clientId, clientId))
      .limit(1);
    return result[0];
  }

  async create(data: Omit<NewOauthClient, "clientSecretHash"> & { clientSecret: string }): Promise<OauthClient> {
    const clientSecretHash = await hashPassword(data.clientSecret);
    const result = await db
      .insert(oauthClients)
      .values({
        ...data,
        clientSecretHash,
      })
      .returning();
    return result[0];
  }

  async verifyClientSecret(clientId: string, clientSecret: string): Promise<boolean> {
    const client = await this.findByClientId(clientId);
    if (!client) return false;
    return verifyPassword(client.clientSecretHash, clientSecret);
  }
}

export class OAuthAuthorizationCodeRepository {
  async create(data: NewOauthAuthorizationCode): Promise<void> {
    await db.insert(oauthAuthorizationCodes).values(data);
  }

  async findByCodeHash(codeHash: string) {
    const result = await db
      .select()
      .from(oauthAuthorizationCodes)
      .where(eq(oauthAuthorizationCodes.codeHash, codeHash))
      .limit(1);
    return result[0];
  }

  async markAsUsed(id: string): Promise<void> {
    await db
      .update(oauthAuthorizationCodes)
      .set({ used: true })
      .where(eq(oauthAuthorizationCodes.id, id));
  }
}

export const oauthClientRepository = new OAuthClientRepository();
export const oauthAuthorizationCodeRepository = new OAuthAuthorizationCodeRepository();
