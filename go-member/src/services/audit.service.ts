import { db } from "../db/index";
import { adminAuditLogs, type NewAdminAuditLog } from "../db/schema";

/**
 * 管理操作審計日誌(審計 P2-12)。
 * 記錄 actor(action 的執行者)、action、target、before/after 快照與 IP,
 * 讓「誰在何時改了什麼」可回溯。
 */
export class AuditService {
  async log(entry: Omit<NewAdminAuditLog, "id" | "createdAt">): Promise<void> {
    await db.insert(adminAuditLogs).values(entry as NewAdminAuditLog).onConflictDoNothing();
  }
}

export const auditService = new AuditService();

/** 從 request 抽出 actor 資訊(authenticate 已設 request.user = { userId, email }) */
export function auditActor(request: any): { actorUserId: string; actorEmail: string; ipAddress: string } {
  return {
    actorUserId: request.user?.userId || null,
    actorEmail: request.user?.email || null,
    ipAddress: request.ip || null,
  };
}
