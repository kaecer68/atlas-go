import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * Tier → Permissions SSOT 對映
 *
 * SSOT 來源: hermes-authz/hermes_authz/permissions.py
 * 同步機制:
 *   1. hermes-authz/scripts/export-tier-permissions.py 輸出 JSON 到 stdout
 *   2. go-member 透過 scripts/sync-tier-permissions.sh 拉到 fixtures/tier-permissions.json
 *   3. 本 service 從 fixtures 讀 JSON(讀時一次 cache)
 *   4. CI 跑 hermes-authz 的 ssot-check.yml + go-member 的 ssot-check.yml 驗證一致
 *
 * 優點:
 *   - 改 hermes-authz 自動同步(透過 script + CI)
 *   - 不再需要 hardcode TIER_PERMISSIONS dict
 *   - tier→permissions 是「配置」,不是「程式邏輯」
 */

interface TierPermissionsData {
  tier_permissions: Record<string, string[]>;
  tier_rate_limit: Record<string, number>;
  permission_keys: string[];
  version: string;
  source: string;
}

class TierPermissionsService {
  private data: TierPermissionsData | null = null;

  private load(): TierPermissionsData {
    if (this.data) return this.data;
    // 從 src/services/ 回到 fixtures/tier-permissions.json
    const path = resolve(__dirname, "../../fixtures/tier-permissions.json");
    try {
      this.data = JSON.parse(readFileSync(path, "utf-8")) as TierPermissionsData;
    } catch (err) {
      throw new Error(
        `Failed to load tier-permissions.json at ${path}: ${(err as Error).message}. ` +
        `執行 scripts/sync-tier-permissions.sh 從 hermes-authz 拉最新 JSON`
      );
    }
    return this.data;
  }

  /**
   * 取得 tier 對應的 permissions
   */
  getPermissionsForTier(tier: string): string[] {
    const data = this.load();
    const perms = data.tier_permissions[tier];
    if (!perms) {
      // fallback: free(避免 throw 影響業務)
      console.warn(`[tier-permissions] Unknown tier "${tier}", falling back to "free"`);
      return data.tier_permissions["free"] || [];
    }
    return perms;
  }

  /**
   * 取得 tier 對應的 rate limit(每分鐘訊息數)
   */
  getRateLimitForTier(tier: string): number {
    const data = this.load();
    return data.tier_rate_limit[tier] ?? 0;
  }

  /**
   * 取得所有 permission keys(給 schema validation 用)
   */
  getAllPermissionKeys(): string[] {
    return this.load().permission_keys;
  }

  /**
   * 取得 SSOT metadata
   */
  getMetadata(): { version: string; source: string } {
    const data = this.load();
    return { version: data.version, source: data.source };
  }

  /**
   * 強制重讀(測試用)
   */
  reload(): void {
    this.data = null;
  }
}

export const tierPermissionsService = new TierPermissionsService();
