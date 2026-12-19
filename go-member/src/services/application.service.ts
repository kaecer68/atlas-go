import { db } from "../db/index";
import { users } from "../db/schema";
import { eq, and, desc, count, sql, isNull } from "drizzle-orm";
import { userRepository } from "../repositories/user.repository";
import { hashPassword } from "../utils/crypto";
import { Errors } from "../utils/errors";
import { sendApplicationSubmittedEmail, sendApplicationApprovedEmail, sendApplicationRejectedEmail } from "./email.service";

export interface ApplicationInput {
  email: string;
  password: string;
  name: string;
  // 選填
  phone?: string;
  gender?: "male" | "female" | "other" | "prefer_not_to_say";
}

export interface ApplicationListItem {
  id: string;
  email: string;
  name: string | null;
  organization: string | null;
  useCase: string | null;
  status: string;
  createdAt: Date;
  approvedAt: Date | null;
  rejectReason: string | null;
}

export class ApplicationService {
  /**
   * 公開申請 — 不需登入
   * 建立一個 user(status=pending)並通知 admin
   */
  async submit(input: ApplicationInput): Promise<{ id: string; email: string; status: string; message: string }> {
    // ─── Email 白名單(測試階段控管) ──────────────────────────────
    // 環境變數 APPROVED_EMAILS 為逗號分隔 email list
    // 留空 = 不限制(開放申請);設定 = 只有名單內 email 可申請
    // 注意:用 process.env 而非 import 的 env singleton(因為 env 在 module load 時就 parse 一次,
    // 測試中改 process.env 後需要即時生效)
    const whitelist = (process.env.APPROVED_EMAILS || "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.length > 0);
    if (whitelist.length > 0 && !whitelist.includes(input.email.toLowerCase())) {
      throw Errors.forbidden(); // 403 — email 不在白名單,不暴露白名單具體名單
    }

    const existingUser = await userRepository.findByEmail(input.email);
    if (existingUser) {
      throw Errors.emailAlreadyExists();
    }

    const passwordHash = await hashPassword(input.password);
    // 7 天白銀體驗期:首次註冊自動獲得
    const TRIAL_DAYS = 7;
    const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);

    const user = await userRepository.create({
      email: input.email,
      passwordHash,
      name: input.name,
      // 審計 S1-5:申請名稱同時寫 display_name(profile/後台讀的是 display_name,
      // 只寫 name 會讓申請者名稱永久丟失)
      displayName: input.name,
      // 選填欄位
      phone: input.phone,
      gender: input.gender,
      status: "approved",  // 預設白名單(申請完成立即可用,平台保留後續管理)
      emailVerified: true,  // 用戶主動填 email 申請等同於 verify,平台保留後續 verify link 加強
      trialEndsAt,          // 7 天白銀體驗期
      loginAttempts: 0,
    });

    // 通知 admin(現有 user.role === 'admin' 的人)
    const admins = await db
      .select({ email: users.email })
      .from(users)
      .where(and(eq(users.role, "admin"), isNull(users.deletedAt)));
    for (const admin of admins) {
      await sendApplicationSubmittedEmail(admin.email, {
        applicantEmail: input.email,
        applicantName: input.name,
        phone: input.phone,
        gender: input.gender,
      });
    }

    // 立即寄 welcome email(預設白名單流程,申請完成即可使用)
    try {
      await sendApplicationApprovedEmail(user.email, user.name);
    } catch (emailErr) {
      // email 寄失敗不影響申請(用戶還是可以登入)
      console.error("[application] failed to send welcome email:", emailErr);
    }

    return {
      id: user.id,
      email: user.email,
      status: user.status,
      message: "歡迎加入!您的帳號已立即啟用,請查收 email 登入。",
    };
  }

  /**
   * Admin 後台 — 列出申請
   */
  async list(status?: string, page = 1, limit = 20): Promise<{
    applications: ApplicationListItem[];
    pagination: { page: number; limit: number; total: number; totalPages: number };
  }> {
    const offset = (page - 1) * limit;
    const conditions = status ? [eq(users.status, status as any)] : [];

    const totalResult = await db
      .select({ count: count() })
      .from(users)
      .where(conditions.length ? and(...conditions) : sql`true`);
    const total = totalResult[0]?.count || 0;

    const list = await db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        organization: users.organization,
        useCase: users.useCase,
        status: users.status,
        createdAt: users.createdAt,
        approvedAt: users.approvedAt,
        rejectReason: users.rejectReason,
      })
      .from(users)
      .where(conditions.length ? and(...conditions) : sql`true`)
      .orderBy(desc(users.createdAt))
      .limit(limit)
      .offset(offset);

    return {
      applications: list as ApplicationListItem[],
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Admin 通過申請 → status=approved,通知申請人
   */
  async approve(applicationId: string, adminId: string): Promise<{ message: string; id: string; status: string }> {
    const user = await userRepository.findById(applicationId);
    if (!user) {
      throw Errors.userNotFound();
    }
    if (user.status !== "pending") {
      throw Errors.validation(`此用戶狀態為 ${user.status},無法通過審核(僅 pending 可審核)`);
    }

    await db
      .update(users)
      .set({
        status: "approved",
        approvedAt: new Date(),
        approvedBy: adminId,
        rejectReason: null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, applicationId));

    await sendApplicationApprovedEmail(user.email, user.name);

    return {
      message: "申請已通過",
      id: applicationId,
      status: "approved",
    };
  }

  /**
   * Admin 拒絕申請 → status=rejected,通知申請人
   */
  async reject(
    applicationId: string,
    adminId: string,
    reason: string
  ): Promise<{ message: string; id: string; status: string }> {
    const user = await userRepository.findById(applicationId);
    if (!user) {
      throw Errors.userNotFound();
    }
    if (user.status !== "pending") {
      throw Errors.validation(`此用戶狀態為 ${user.status},無法拒絕(僅 pending 可拒絕)`);
    }

    await db
      .update(users)
      .set({
        status: "rejected",
        approvedAt: null,
        approvedBy: adminId,
        rejectReason: reason,
        updatedAt: new Date(),
      })
      .where(eq(users.id, applicationId));

    await sendApplicationRejectedEmail(user.email, user.name, reason);

    return {
      message: "申請已拒絕",
      id: applicationId,
      status: "rejected",
    };
  }
}

export const applicationService = new ApplicationService();
