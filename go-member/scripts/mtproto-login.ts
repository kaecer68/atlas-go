/**
 * MTProto 登入 CLI(TASKS/vip-room-mtproto.md)
 *
 * 用法:
 *   npx tsx scripts/mtproto-login.ts                    # 送出驗證碼,印出 needsCode
 *   npx tsx scripts/mtproto-login.ts --wait             # 送出驗證碼後「等待」code(推薦)
 *   TG_LOGIN_CODE=12345 npx tsx scripts/mtproto-login.ts   # 用 env code 完成登入
 *   npx tsx scripts/mtproto-login.ts --code 12345       # 用 CLI 參數完成登入
 *   npx tsx scripts/mtproto-login.ts --password xxx     # 2FA(若有)
 *
 * 成功後 session 字串自動寫入 .env(TG_SESSION_STRING,gitignored)。
 *
 * ⚠️ 驗證碼流程注意: 每次 sendCode 都會使舊 code 失效(重跑 = 重送 = 舊 code 變 INVALID)。
 *   所以「重跑」流程仰賴 .mtproto-login-state.json 存 phoneCodeHash(10 分鐘內有效)。
 *   `--wait` 模式: 送 code 後在同一程序內輪詢等待 code(從 .mtproto-login-code.txt 或
 *   TG_LOGIN_CODE 讀取),agent 拿到業主的 code 後寫入該檔即可完成登入,零重送。
 */
import { config } from "dotenv";
config();
import * as fs from "fs";
import * as path from "path";
import { mtprotoLogin, getMtprotoStatus } from "../src/services/mtproto-bot.service";

const CODE_FILE = path.join(process.cwd(), ".mtproto-login-code.txt");
const WAIT_TIMEOUT_MS = 10 * 60 * 1000; // 最多等 10 分鐘

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForCode(): Promise<string | undefined> {
  const start = Date.now();
  while (Date.now() - start < WAIT_TIMEOUT_MS) {
    // 1. env(agent 可能設好再啟動)
    if (process.env.TG_LOGIN_CODE) return process.env.TG_LOGIN_CODE.trim();
    // 2. code 檔(agent 收到業主 code 後寫入)
    try {
      if (fs.existsSync(CODE_FILE)) {
        const raw = fs.readFileSync(CODE_FILE, "utf8").trim();
        if (/^\d{4,6}$/.test(raw)) return raw;
      }
    } catch { /* ignore */ }
    await sleep(2000);
  }
  return undefined;
}

async function main() {
  const status = getMtprotoStatus();
  console.log("[mtproto-login] status:", JSON.stringify(status, null, 2));

  if (!status.configured) {
    console.error("❌ TG_API_ID / TG_API_HASH / TG_SESSION_PHONE 未設定(.env)");
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const codeIdx = args.indexOf("--code");
  const code = codeIdx >= 0 ? args[codeIdx + 1] : undefined;
  const pwdIdx = args.indexOf("--password");
  const password = pwdIdx >= 0 ? args[pwdIdx + 1] : undefined;
  const waitMode = args.includes("--wait");

  // 第一次嘗試(送出驗證碼;若已有 code + 新鮮 state 則直接用)
  let result = await mtprotoLogin({ code, password });

  if (!result.ok && result.needsCode && waitMode) {
    // ── 等待模式:送一次 code → 等待 → 嘗試登入;失敗(code 過期/無效)自動重送(最多 3 輪) ──
    for (let cycle = 1; cycle <= 3; cycle++) {
      console.log(`[cycle ${cycle}] 已送出驗證碼,等待業主 code(寫入 .mtproto-login-code.txt 或設 TG_LOGIN_CODE)...`);
      if (fs.existsSync(CODE_FILE)) fs.unlinkSync(CODE_FILE); // 清舊檔
      const waitedCode = await waitForCode();
      if (!waitedCode) {
        console.error("❌ 等待驗證碼逾時(10 分鐘)。請重跑本腳本重新送 code。");
        process.exit(4);
      }
      console.log("✅ 收到 code:", waitedCode);
      result = await mtprotoLogin({ code: waitedCode, password });
      if (result.ok) break;
      if (result.needsCode) {
        // code 無效/過期 → 清 state,下一輪重送
        console.warn(`⚠️ code 登入失敗(${result.reason}); 清 state,下一輪重新送 code...`);
        try { if (fs.existsSync(".mtproto-login-state.json")) fs.unlinkSync(".mtproto-login-state.json"); } catch { /* ignore */ }
        continue;
      }
      break; // 其他錯誤(2FA/網路)→ 不重送
    }
  }

  if (result.ok) {
    console.log("✅ MTProto 登入成功");
    console.log("   userId:", result.userId || "(已存在 session)");
    console.log("   sessionString 已存 .env (TG_SESSION_STRING, 長度", result.sessionString?.length, ")");
    try { if (fs.existsSync(CODE_FILE)) fs.unlinkSync(CODE_FILE); } catch { /* ignore */ }
    console.log("下一步: npx tsx scripts/mtproto-e2e.ts 建測試群組");
    process.exit(0);
  }
  if (result.needsCode) {
    console.log("📱 需要 Telegram 驗證碼(已向業主帳號送出)");
    console.log("   codeViaApp:", result.codeViaApp ? "Telegram App 推送(請業主看 Telegram)" : "SMS");
    console.log("   拿到 code 後: 寫入 .mtproto-login-code.txt 或重跑 TG_LOGIN_CODE=XXXXXX npx tsx scripts/mtproto-login.ts");
    process.exit(2);
  }
  if (result.needsPassword) {
    console.log("🔒 帳號有 2FA: --password <2FA密碼> 重跑");
    process.exit(3);
  }
  console.error("❌ 登入失敗:", result.reason);
  process.exit(1);
}

main();
