import { oauthClientRepository } from "../repositories/oauth.repository";
import { env } from "../config/index";
import { db } from "./index";
import { brandAssets, membershipTiers, settings } from "./schema";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { resolveLogoUploadDir } from "../utils/uploads";

// 會員定價(free/basic/pro 已定;1200 階層名稱待定,先不建 tier,欄位已預留)
//   free  = 0 NTD/月
//   basic = 300 NTD/月
//   pro   = 600 NTD/月
//   1200  = 名稱待定(預留)
export const DEFAULT_MEMBERSHIP_TIERS = [
  {
    tierId: "free",
    name: "一般會員",
    displayName: "一般觀眾",
    description: "免費會員: 可加入開放社群聊天室(唯讀,不能對機器人發問)",
    discount: 0,
    commissionRate: 0,
    price: 0,
    sortOrder: 0,
  },
  {
    tierId: "basic",
    name: "銀級會員",
    displayName: "白銀",
    description: "付費會員: 可加入開放社群聊天室並對機器人發問",
    discount: 0,
    commissionRate: 0,
    price: 300,
    sortOrder: 1,
  },
  {
    tierId: "pro",
    name: "金級會員",
    displayName: "黃金",
    description: "付費會員: 個人 VIP 室機器人發問",
    discount: 0,
    commissionRate: 0,
    price: 600,
    sortOrder: 2,
  },
  {
    tierId: "platinum",
    name: "尊榮會員",
    displayName: "尊榮",
    description: "自架 AI 機器人接入 Atlas-Go",
    discount: 0,
    commissionRate: 0,
    price: 1200,
    sortOrder: 3,
  },
];

export // 非私密 default settings(私密值:bank_account / line_pay_id / jkopay_id / support_line_id / billing_email
// 留空,由業主透過 admin 介面填;此 seed 只放對外公開的 placeholder 與業務策略值)
const DEFAULT_PUBLIC_SETTINGS: Record<string, string> = {
  support_email: "support@atlas-go.example.com",
  studio_name: "",
  yearly_multiplier: "10",
};

export async function seedSettings() {
  for (const [key, value] of Object.entries(DEFAULT_PUBLIC_SETTINGS)) {
    // ON CONFLICT DO NOTHING — 不覆蓋業主 admin 已填的值
    await db
      .insert(settings)
      .values({ key, value })
      .onConflictDoNothing({ target: settings.key });
  }
  console.log(`Seeded ${Object.keys(DEFAULT_PUBLIC_SETTINGS).length} public settings`);
}

export async function seedMembershipTiers() {
  for (const tier of DEFAULT_MEMBERSHIP_TIERS) {
    // upsert(ON CONFLICT DO UPDATE):並行測試/重跑不會 duplicate
    await db
      .insert(membershipTiers)
      .values(tier)
      .onConflictDoUpdate({
        target: membershipTiers.tierId,
        set: {
          price: tier.price,
          name: tier.name,
          displayName: tier.displayName || null,
          description: tier.description,
          sortOrder: tier.sortOrder,
        },
      });
  }
  console.log(`Seeded ${DEFAULT_MEMBERSHIP_TIERS.length} membership tiers`);
}


// ==========================================================================
// 預設品牌 logo seed(Track B-1)
// - brand_assets 為空時:從本機 Desktop 的 ATLAS-GO-0.png 複製到 uploads/logos/
// - 讀 PNG 尺寸 + 檔案大小寫入 DB,設 isActive=true
// - 已有資料(含 admin 之後上傳的)一律不覆蓋
// - 來源檔不存在時跳過(不 crash seed),前端有 built-in fallback
// ==========================================================================
// 預設 logo 來源:可用 LOGO_SOURCE_PATH env 覆寫(部署機路徑不同,如 iMac /Users/kk/Desktop/...)
export const DEFAULT_BRAND_ASSET_SOURCE =
  process.env.LOGO_SOURCE_PATH || "/Users/kaecer/Desktop/atlas-logo/ATLAS-GO-0.png";
export const DEFAULT_BRAND_ASSET = {
  slug: "atlas-go-primary",
  name: "ATLAS-GO Logo Gold",
  filename: "ATLAS-GO-0.png",
  publicUrl: "/public/uploads/logos/ATLAS-GO-0.png",
  mimeType: "image/png",
};

// 從 PNG 檔頭 (IHDR chunk) 讀 width/height,零依賴
function readPngSize(filePath: string): { width: number; height: number } {
  const buf = readFileSync(filePath);
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) {
    throw new Error("Not a PNG file: " + filePath);
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

export async function seedBrandAsset() {
  const existing = await db.select({ id: brandAssets.id }).from(brandAssets).limit(1);
  if (existing.length > 0) {
    console.log("brand_assets 已有資料,跳過預設 logo seed");
    return;
  }

  if (!existsSync(DEFAULT_BRAND_ASSET_SOURCE)) {
    console.warn(`[seed] 預設 logo 來源不存在,跳過: ${DEFAULT_BRAND_ASSET_SOURCE}`);
    return;
  }

  // uploads/logos/ 不存在就 mkdir -p(統一解析,見 utils/uploads.ts)
  const uploadsDir = resolveLogoUploadDir();
  mkdirSync(uploadsDir, { recursive: true });
  const destFile = join(uploadsDir, DEFAULT_BRAND_ASSET.filename);
  copyFileSync(DEFAULT_BRAND_ASSET_SOURCE, destFile);

  const { width, height } = readPngSize(destFile);
  const sizeBytes = statSync(destFile).size;

  await db
    .insert(brandAssets)
    .values({
      slug: DEFAULT_BRAND_ASSET.slug,
      name: DEFAULT_BRAND_ASSET.name,
      filePath: destFile,
      publicUrl: DEFAULT_BRAND_ASSET.publicUrl,
      mimeType: DEFAULT_BRAND_ASSET.mimeType,
      sizeBytes,
      width,
      height,
      isActive: true,
      uploadedBy: null,
    })
    .onConflictDoNothing({ target: brandAssets.slug });

  console.log(`Seeded default brand asset (${DEFAULT_BRAND_ASSET.name}, ${width}x${height}, ${sizeBytes} bytes)`);
}

async function seed() {
  console.log("Seeding database...");

  if (env.OAUTH_CLIENTS) {
    const clients = env.OAUTH_CLIENTS.split(",").map((client) => client.trim());

    for (const clientStr of clients) {
      // 格式: clientId:clientSecret:redirectUri1,redirectUri2
      // ⚠️ 不能用 split(":") — redirect URI 本身含冒號(http://…)會被切碎(部署驗證發現)
      const firstSep = clientStr.indexOf(":");
      const clientId = firstSep > 0 ? clientStr.slice(0, firstSep) : "";
      const rest = firstSep > 0 ? clientStr.slice(firstSep + 1) : "";
      const secondSep = rest.indexOf(":");
      const clientSecret = secondSep > 0 ? rest.slice(0, secondSep) : "";
      const redirectUris = secondSep > 0 ? rest.slice(secondSep + 1).split(",").map((u) => u.trim()).filter(Boolean) : [];

      if (clientId && clientSecret && redirectUris.length > 0) {
        const existing = await oauthClientRepository.findByClientId(clientId);
        if (!existing) {
          await oauthClientRepository.create({
            clientId,
            clientSecret,
            name: clientId,
            redirectUris,
            scopes: ["openid", "profile", "email"],
          });
          console.log(`Created OAuth client: ${clientId}`);
        }
      }
    }
  }

  await seedSettings();
  await seedMembershipTiers();
  await seedBrandAsset();
  console.log("Seeding complete!");
}

if (require.main === module) {
  seed().catch(console.error);
}
