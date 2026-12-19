import { db } from "../db/index";
import { settings } from "../db/schema";
import { eq } from "drizzle-orm";

// ─────────────────────────────────────────────────────────────
// 系統設定(key-value)
// 收款/客服資訊由業主在 admin 後台填寫(人工對帳模式 checkout 讀取)
// ─────────────────────────────────────────────────────────────

// 設定 key 定義
export const SETTING_KEYS = [
  "support_line_id",   // 客服 LINE 官方帳號 ID
  "support_email",     // 客服 Email
  "bank_account",      // 銀行轉帳收款帳戶(銀行名+分行+帳號+戶名)
  "line_pay_id",       // LINE Pay 好友 ID
  "jkopay_id",         // 街口支付 ID
  "studio_name",       // 工作室名稱
  "yearly_multiplier", // 年贊助優惠倍率(預設 10 個月)
  "billing_email",     // 撤回贊助 Email
  "vip_expiry_policy", // VIP 房到期政策: suspend(暫停保留) | release(釋放回池)
] as const;

// 預設值(placeholder,業主可改)
export const DEFAULT_SETTINGS: Record<string, string> = {
  support_line_id: "",
  support_email: "support@atlas-go.example.com",
  bank_account: "",
  line_pay_id: "",
  jkopay_id: "",
  studio_name: "",
  yearly_multiplier: "10",
  billing_email: "",
  vip_expiry_policy: "suspend",
};

export class SettingsService {
  /** 讀單一設定(無值回預設) */
  async get(key: string): Promise<string> {
    const row = await db.select().from(settings).where(eq(settings.key, key)).limit(1);
    return row[0]?.value ?? DEFAULT_SETTINGS[key] ?? "";
  }

  /** 讀全部設定(含預設) */
  async getAll(): Promise<Record<string, string>> {
    const rows = await db.select().from(settings);
    const result: Record<string, string> = { ...DEFAULT_SETTINGS };
    for (const r of rows) {
      result[r.key] = r.value ?? "";
    }
    return result;
  }

  /** 批量寫入設定(upsert) */
  async setAll(values: Record<string, string>): Promise<Record<string, string>> {
    for (const [key, value] of Object.entries(values)) {
      if (!(SETTING_KEYS as readonly string[]).includes(key)) {
        continue; // 忽略未知 key
      }
      await db
        .insert(settings)
        .values({ key, value: value ?? "" })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value: value ?? "", updatedAt: new Date() },
        });
    }
    return this.getAll();
  }

  /** 讀 yearly_multiplier 為數字 */
  async getYearlyMultiplier(): Promise<number> {
    const v = await this.get("yearly_multiplier");
    const n = parseInt(v, 10);
    return isNaN(n) || n <= 0 ? 10 : n;
  }
}

export const settingsService = new SettingsService();
