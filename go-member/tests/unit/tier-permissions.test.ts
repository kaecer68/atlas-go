import { describe, it, expect, beforeAll } from "vitest";
import { tierPermissionsService } from "../../src/services/tier-permissions.service";

describe("tierPermissionsService(SSOT 從 hermes-authz)", () => {
  beforeAll(() => {
    // 強制重讀(確保測試從 fixtures 拿最新)
    tierPermissionsService.reload();
  });

  describe("tier_permissions", () => {
    it("free 只有 chat.group.read", () => {
      expect(tierPermissionsService.getPermissionsForTier("free")).toEqual(["chat.group.read"]);
    });

    it("basic 包含 chat.group.ask + tool.atlas.query", () => {
      const perms = tierPermissionsService.getPermissionsForTier("basic");
      expect(perms).toContain("chat.group.ask");
      expect(perms).toContain("tool.atlas.query");
      expect(perms).toContain("chat.group.read");
    });

    it("pro 含 chat.vip.room", () => {
      const perms = tierPermissionsService.getPermissionsForTier("pro");
      expect(perms).toContain("chat.vip.room");
      expect(perms).not.toContain("mcp.access");
    });

    it("platinum 包含所有 permissions + mcp.access", () => {
      const perms = tierPermissionsService.getPermissionsForTier("platinum");
      expect(perms).toContain("mcp.access");
      expect(perms).toContain("chat.vip.room");
      expect(perms).toContain("tool.atlas.query");
      expect(perms).toContain("chat.group.ask");
      expect(perms).toContain("chat.group.read");
    });

    it("未知 tier fallback 到 free(不 throw)", () => {
      const perms = tierPermissionsService.getPermissionsForTier("nonexistent");
      expect(perms).toEqual(["chat.group.read"]);
    });
  });

  describe("tier_rate_limit", () => {
    it("free = 0, basic = 10, pro = 60, platinum = 120", () => {
      expect(tierPermissionsService.getRateLimitForTier("free")).toBe(0);
      expect(tierPermissionsService.getRateLimitForTier("basic")).toBe(10);
      expect(tierPermissionsService.getRateLimitForTier("pro")).toBe(60);
      expect(tierPermissionsService.getRateLimitForTier("platinum")).toBe(120);
    });
  });

  describe("metadata", () => {
    it("回傳 SSOT 來源 + 版本", () => {
      const meta = tierPermissionsService.getMetadata();
      expect(meta.source).toBe("hermes-authz/hermes_authz/permissions.py");
      expect(meta.version).toBe("1.0");
    });

    it("getAllPermissionKeys 含 6 個 permission keys", () => {
      const keys = tierPermissionsService.getAllPermissionKeys();
      expect(keys.length).toBe(6);
      expect(keys).toContain("mcp.access");
      expect(keys).toContain("tool.atlas.query");
    });
  });

  describe("SSOT sync 驗證", () => {
    it("fixtures/tier-permissions.json 存在且格式正確", () => {
      const path = require("path").resolve(__dirname, "../../fixtures/tier-permissions.json");
      expect(require("fs").existsSync(path)).toBe(true);
      const data = JSON.parse(require("fs").readFileSync(path, "utf-8"));
      expect(data.tier_permissions).toBeDefined();
      expect(data.tier_rate_limit).toBeDefined();
      expect(data.permission_keys).toBeDefined();
      expect(data.source).toContain("hermes-authz");
    });

    it("platinum tier 包含 mcp.access(對齊 hermes-authz SSOT)", () => {
      // 此測試若失敗 → 兩個 repo 的 SSOT 已 drift
      // 解法:bash scripts/sync-tier-permissions.sh
      const path = require("path").resolve(__dirname, "../../fixtures/tier-permissions.json");
      const data = JSON.parse(require("fs").readFileSync(path, "utf-8"));
      expect(data.tier_permissions.pl).toBeUndefined(); // 確認用 "platinum" 不是 "pl"
      expect(data.tier_permissions.platinum).toContain("mcp.access");
    });
  });
});
