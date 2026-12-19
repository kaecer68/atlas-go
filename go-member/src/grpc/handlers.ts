import * as grpc from "@grpc/grpc-js";
import { religionService } from "../services/religion.service";
import { membershipTierService } from "../services/membership-tier.service";
import { userRepository } from "../repositories/user.repository";
import { userPlatformRepository } from "../repositories/user-platform.repository";
import { tierPermissionsService } from "../services/tier-permissions.service";

function toProtoTimestamp(date: Date): string {
  return date.toISOString();
}

// ─────────────────────────────────────────────────────────────
// 權限查詢(hermes-authz 消費介面)
// tier → permissions + rate-limit 從 fixtures/tier-permissions.json 讀
// SSOT: hermes-authz/hermes_authz/permissions.py
// 同步: scripts/sync-tier-permissions.sh
// ─────────────────────────────────────────────────────────────
function getTierPermissions(tier: string): string[] {
  return tierPermissionsService.getPermissionsForTier(tier);
}

function getTierRateLimit(tier: string): number {
  return tierPermissionsService.getRateLimitForTier(tier);
}

// proto enum name(proto-loader enums: String 模式)
const TIER_ENUM_NAME: Record<string, string> = {
  free: "TIER_FREE",
  basic: "TIER_BASIC",
  pro: "TIER_PRO",
  platinum: "TIER_PLATINUM",
};

const STATUS_ACTIVE = "STATUS_ACTIVE";
const STATUS_EXPIRED = "STATUS_EXPIRED";

interface MembershipInfo {
  tier: string;          // 人類可讀 "free"|"basic"|"pro"
  tierEnum: string;      // proto enum name "TIER_FREE" 等
  status: string;        // proto enum name
  expiresAt: string;     // ISO8601;空 = 永久/未付費
  permissions: string[];
  rateLimit: number;
}

function resolveMembership(user: {
  membershipTier: string | null;
  membershipExpiresAt: Date | null;
  trialEndsAt?: Date | null;
}): MembershipInfo {
  const tier = (user.membershipTier || "free") as string;
  const now = new Date();
  const expired = user.membershipExpiresAt
    ? user.membershipExpiresAt.getTime() <= now.getTime()
    : false;

  // 7 天白銀體驗期:無付費 tier 但 trial 未過期 → 視同 basic(白銀)
  const trialActive = !!user.trialEndsAt && user.trialEndsAt.getTime() > now.getTime();
  const effectiveTier = expired
    ? "free"
    : (tier !== "free" ? tier : (trialActive ? "basic" : "free"));

  return {
    tier: effectiveTier,
    tierEnum: TIER_ENUM_NAME[effectiveTier] || "TIER_FREE",
    status: expired ? STATUS_EXPIRED : STATUS_ACTIVE,
    expiresAt: user.membershipExpiresAt || (trialActive ? user.trialEndsAt : null)
      ? (user.membershipExpiresAt || user.trialEndsAt)!.toISOString()
      : "",
    permissions: getTierPermissions(effectiveTier),
    rateLimit: expired ? 0 : getTierRateLimit(tier),
  };
}

// anonymous 用戶(platform id 未綁定 go-member)— 視同 free
const ANONYMOUS_MEMBERSHIP: MembershipInfo = {
  tier: "free",
  tierEnum: "TIER_FREE",
  status: STATUS_ACTIVE,
  expiresAt: "",
  permissions: tierPermissionsService.getPermissionsForTier("free"),
  rateLimit: 0,
};

export const memberGrpcHandlers = {
  ListReligions: async (
    _call: grpc.ServerUnaryCall<any, any>,
    callback: grpc.sendUnaryData<any>
  ) => {
    try {
      const religions = await religionService.listAll();
      callback(null, {
        religions: religions.map((r) => ({
          id: r.id,
          name: r.name,
          displayName: r.displayName,
          description: r.description || "",
          sortOrder: r.sortOrder,
          isActive: r.isActive,
          createdAt: toProtoTimestamp(r.createdAt),
          updatedAt: toProtoTimestamp(r.updatedAt),
        })),
      });
    } catch (error: any) {
      callback({
        code: grpc.status.INTERNAL,
        message: error.message,
      });
    }
  },

  GetReligion: async (
    call: grpc.ServerUnaryCall<any, any>,
    callback: grpc.sendUnaryData<any>
  ) => {
    try {
      const { name } = call.request;
      const religion = await religionService.getByName(name);
      if (!religion) {
        callback({
          code: grpc.status.NOT_FOUND,
          message: "Religion not found",
        });
        return;
      }
      callback(null, {
        id: religion.id,
        name: religion.name,
        displayName: religion.displayName,
        description: religion.description || "",
        sortOrder: religion.sortOrder,
        isActive: religion.isActive,
        createdAt: toProtoTimestamp(religion.createdAt),
        updatedAt: toProtoTimestamp(religion.updatedAt),
      });
    } catch (error: any) {
      callback({
        code: grpc.status.INTERNAL,
        message: error.message,
      });
    }
  },

  CreateReligion: async (
    call: grpc.ServerUnaryCall<any, any>,
    callback: grpc.sendUnaryData<any>
  ) => {
    try {
      const { name, displayName, description, sortOrder } = call.request;
      const religion = await religionService.create({
        name,
        displayName,
        description,
        sortOrder: sortOrder || 0,
      });
      callback(null, {
        id: religion.id,
        name: religion.name,
        displayName: religion.displayName,
        description: religion.description || "",
        sortOrder: religion.sortOrder,
        isActive: religion.isActive,
        createdAt: toProtoTimestamp(religion.createdAt),
        updatedAt: toProtoTimestamp(religion.updatedAt),
      });
    } catch (error: any) {
      callback({
        code: grpc.status.INTERNAL,
        message: error.message,
      });
    }
  },

  UpdateReligion: async (
    call: grpc.ServerUnaryCall<any, any>,
    callback: grpc.sendUnaryData<any>
  ) => {
    try {
      const { name, displayName, description, sortOrder, isActive } = call.request;
      const religion = await religionService.getByName(name);
      if (!religion) {
        callback({
          code: grpc.status.NOT_FOUND,
          message: "Religion not found",
        });
        return;
      }
      const updated = await religionService.update(religion.id, {
        displayName,
        description,
        sortOrder,
        isActive,
      });
      callback(null, {
        id: updated.id,
        name: updated.name,
        displayName: updated.displayName,
        description: updated.description || "",
        sortOrder: updated.sortOrder,
        isActive: updated.isActive,
        createdAt: toProtoTimestamp(updated.createdAt),
        updatedAt: toProtoTimestamp(updated.updatedAt),
      });
    } catch (error: any) {
      callback({
        code: grpc.status.INTERNAL,
        message: error.message,
      });
    }
  },

  DeleteReligion: async (
    call: grpc.ServerUnaryCall<any, any>,
    callback: grpc.sendUnaryData<any>
  ) => {
    try {
      const { name } = call.request;
      const religion = await religionService.getByName(name);
      if (!religion) {
        callback({
          code: grpc.status.NOT_FOUND,
          message: "Religion not found",
        });
        return;
      }
      await religionService.delete(religion.id);
      callback(null, {
        success: true,
        message: "Religion deleted successfully",
      });
    } catch (error: any) {
      callback({
        code: grpc.status.INTERNAL,
        message: error.message,
      });
    }
  },

  ListMembershipTiers: async (
    _call: grpc.ServerUnaryCall<any, any>,
    callback: grpc.sendUnaryData<any>
  ) => {
    try {
      const tiers = await membershipTierService.listAll();
      callback(null, {
        tiers: tiers.map((t) => ({
          id: t.id,
          tierId: t.tierId,
          name: t.name,
          description: t.description || "",
          discount: t.discount,
          discountDescription: t.discountDescription || "",
          commissionRate: t.commissionRate,
          commissionDescription: t.commissionDescription || "",
          sortOrder: t.sortOrder,
          isActive: t.isActive,
          createdAt: toProtoTimestamp(t.createdAt),
          updatedAt: toProtoTimestamp(t.updatedAt),
        })),
      });
    } catch (error: any) {
      callback({
        code: grpc.status.INTERNAL,
        message: error.message,
      });
    }
  },

  GetMembershipTier: async (
    call: grpc.ServerUnaryCall<any, any>,
    callback: grpc.sendUnaryData<any>
  ) => {
    try {
      const { tierId } = call.request;
      const tier = await membershipTierService.getByTierId(tierId);
      if (!tier) {
        callback({
          code: grpc.status.NOT_FOUND,
          message: "Membership tier not found",
        });
        return;
      }
      callback(null, {
        id: tier.id,
        tierId: tier.tierId,
        name: tier.name,
        description: tier.description || "",
        discount: tier.discount,
        discountDescription: tier.discountDescription || "",
        commissionRate: tier.commissionRate,
        commissionDescription: tier.commissionDescription || "",
        sortOrder: tier.sortOrder,
        isActive: tier.isActive,
        createdAt: toProtoTimestamp(tier.createdAt),
        updatedAt: toProtoTimestamp(tier.updatedAt),
      });
    } catch (error: any) {
      callback({
        code: grpc.status.INTERNAL,
        message: error.message,
      });
    }
  },

  CreateMembershipTier: async (
    call: grpc.ServerUnaryCall<any, any>,
    callback: grpc.sendUnaryData<any>
  ) => {
    try {
      const {
        tierId,
        name,
        description,
        discount,
        discountDescription,
        commissionRate,
        commissionDescription,
        sortOrder,
      } = call.request;
      const tier = await membershipTierService.create({
        tierId,
        name,
        description,
        discount: discount || 0,
        discountDescription,
        commissionRate: commissionRate || 0,
        commissionDescription,
        sortOrder: sortOrder || 0,
      });
      callback(null, {
        id: tier.id,
        tierId: tier.tierId,
        name: tier.name,
        description: tier.description || "",
        discount: tier.discount,
        discountDescription: tier.discountDescription || "",
        commissionRate: tier.commissionRate,
        commissionDescription: tier.commissionDescription || "",
        sortOrder: tier.sortOrder,
        isActive: tier.isActive,
        createdAt: toProtoTimestamp(tier.createdAt),
        updatedAt: toProtoTimestamp(tier.updatedAt),
      });
    } catch (error: any) {
      callback({
        code: grpc.status.INTERNAL,
        message: error.message,
      });
    }
  },

  UpdateMembershipTier: async (
    call: grpc.ServerUnaryCall<any, any>,
    callback: grpc.sendUnaryData<any>
  ) => {
    try {
      const {
        tierId,
        name,
        description,
        discount,
        discountDescription,
        commissionRate,
        commissionDescription,
        sortOrder,
        isActive,
      } = call.request;
      const tier = await membershipTierService.getByTierId(tierId);
      if (!tier) {
        callback({
          code: grpc.status.NOT_FOUND,
          message: "Membership tier not found",
        });
        return;
      }
      const updated = await membershipTierService.update(tier.id, {
        name,
        description,
        discount,
        discountDescription,
        commissionRate,
        commissionDescription,
        sortOrder,
        isActive,
      });
      callback(null, {
        id: updated.id,
        tierId: updated.tierId,
        name: updated.name,
        description: updated.description || "",
        discount: updated.discount,
        discountDescription: updated.discountDescription || "",
        commissionRate: updated.commissionRate,
        commissionDescription: updated.commissionDescription || "",
        sortOrder: updated.sortOrder,
        isActive: updated.isActive,
        createdAt: toProtoTimestamp(updated.createdAt),
        updatedAt: toProtoTimestamp(updated.updatedAt),
      });
    } catch (error: any) {
      callback({
        code: grpc.status.INTERNAL,
        message: error.message,
      });
    }
  },

  DeleteMembershipTier: async (
    call: grpc.ServerUnaryCall<any, any>,
    callback: grpc.sendUnaryData<any>
  ) => {
    try {
      const { tierId } = call.request;
      const tier = await membershipTierService.getByTierId(tierId);
      if (!tier) {
        callback({
          code: grpc.status.NOT_FOUND,
          message: "Membership tier not found",
        });
        return;
      }
      await           await membershipTierService.delete(tier.id);
          callback(null, {
            success: true,
            message: "Membership tier deleted successfully",
          });
        } catch (error: any) {
          callback({
            code: grpc.status.INTERNAL,
            message: error.message,
          });
        }
      },

      // ─────────────────────────────────────────────
      // 權限查詢(hermes-authz 消費介面)
      // ─────────────────────────────────────────────
      GetMembership: async (
        call: grpc.ServerUnaryCall<any, any>,
        callback: grpc.sendUnaryData<any>
      ) => {
        try {
          const { userId } = call.request;
          const user = await userRepository.findById(userId);
          if (!user || user.deletedAt) {
            callback({
              code: grpc.status.NOT_FOUND,
              message: "User not found",
            });
            return;
          }
          const info = resolveMembership(user);
          callback(null, {
            userId: user.id,
            platformUserId: "",
            tier: info.tierEnum,
            status: info.status,
            membershipExpiresAt: info.expiresAt,
            permissions: info.permissions,
            isAnonymous: false,
            rateLimitPerMinute: info.rateLimit,
          });
        } catch (error: any) {
          callback({
            code: grpc.status.INTERNAL,
            message: error.message,
          });
        }
      },

      GetMembershipByPlatform: async (
        call: grpc.ServerUnaryCall<any, any>,
        callback: grpc.sendUnaryData<any>
      ) => {
        try {
          const { platform, platformUserId } = call.request;
          // Phase 0: 先查 user_platforms(社群綁定);fallback users(provider, providerId) 向後相容。
          const user = await userPlatformRepository.findUserByPlatform(platform, platformUserId);

          // 查無綁定 → anonymous(free 權限,視同免費用戶)
          if (!user || user.deletedAt) {
            callback(null, {
              userId: "",
              platformUserId: platformUserId,
              tier: ANONYMOUS_MEMBERSHIP.tierEnum,
              status: ANONYMOUS_MEMBERSHIP.status,
              membershipExpiresAt: "",
              permissions: ANONYMOUS_MEMBERSHIP.permissions,
              isAnonymous: true,
              rateLimitPerMinute: ANONYMOUS_MEMBERSHIP.rateLimit,
            });
            return;
          }

          const info = resolveMembership(user);
          callback(null, {
            userId: user.id,
            platformUserId: platformUserId,
            tier: info.tierEnum,
            status: info.status,
            membershipExpiresAt: info.expiresAt,
            permissions: info.permissions,
            isAnonymous: false,
            rateLimitPerMinute: info.rateLimit,
          });
        } catch (error: any) {
          callback({
            code: grpc.status.INTERNAL,
            message: error.message,
          });
        }
      },

      CheckPermission: async (
        call: grpc.ServerUnaryCall<any, any>,
        callback: grpc.sendUnaryData<any>
      ) => {
        try {
          const { userId, permission } = call.request;
          const user = await userRepository.findById(userId);
          if (!user || user.deletedAt) {
            callback(null, {
              allowed: false,
              tier: "free",
              reason: "user not found",
            });
            return;
          }
          const info = resolveMembership(user);
          const allowed = info.permissions.includes(permission);
          callback(null, {
            allowed,
            tier: info.tier,
            reason: allowed
              ? ""
              : `tier ${info.tier} does not include permission "${permission}"`,
          });
        } catch (error: any) {
          callback({
            code: grpc.status.INTERNAL,
            message: error.message,
          });
        }
      },
    };
