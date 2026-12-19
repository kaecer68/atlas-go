/**
 * MTProto 真實 e2e(TASKS/vip-room-mtproto.md)
 *
 * 流程: 登入(需已登入/TG_SESSION_STRING)→ 建 1 個測試群組 →
 *       bot admin 驗證(Bot API)→ invite link → addPoolGroup 入池 →
 *       印出 chatId + invite link + 群組名稱(證據)。
 *
 * 用法:
 *   npx tsx scripts/mtproto-e2e.ts [--title "測試群組名稱"] [--keep]
 */
import { config } from "dotenv";
config();
import { mtprotoLogin, mtprotoCreateGroup, getMtprotoStatus } from "../src/services/mtproto-bot.service";
import { addPoolGroup, getPoolStats } from "../src/services/vip-room.service";
import { telegramGetChat, telegramGetMe, telegramGetChatMember, telegramCreateInviteLink } from "../src/services/telegram-bot.service";

async function main() {
  const status = getMtprotoStatus();
  console.log("[mtproto-e2e] status:", JSON.stringify(status));

  if (!status.configured) {
    console.error("❌ TG_* 未設定"); process.exit(1);
  }

  // 1. 登入(有 session 直接 ok;需要 code 則提示)
  const login = await mtprotoLogin();
  if (login.needsCode) {
    console.error("❌ 需要驗證碼: 先跑 npx tsx scripts/mtproto-login.ts(拿 code 填 TG_LOGIN_CODE 重跑)");
    process.exit(2);
  }
  if (!login.ok) {
    console.error("❌ 登入失敗:", login.reason); process.exit(1);
  }
  console.log("✅ 已登入 MTProto");

  // 2. 建測試群組
  const args = process.argv.slice(2);
  const titleIdx = args.indexOf("--title");
  const title = titleIdx >= 0 ? args[titleIdx + 1] : `VIP E2E 測試群 ${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`;
  console.log(`[e2e] 建群: ${title}`);
  const created = await mtprotoCreateGroup(title, { intervalMs: 1000 }); // e2e 單群,節流縮短
  if (!created.ok) {
    console.error("❌ 建群失敗:", created.reason); process.exit(1);
  }
  const group = created.group;
  console.log("✅ 群組建立成功");
  console.log("   chatId:", group.chatId);
  console.log("   channelId:", group.channelId);
  console.log("   inviteLink(MTProto):", group.inviteLink);

  // 3. Bot API 驗證:bot 在群內且是 admin
  const me = await telegramGetMe();
  console.log("[e2e] bot:", me.id, "@" + (me.username || "?"), me.first_name);
  const member = await telegramGetChatMember(group.chatId, me.id);
  console.log("[e2e] bot member status:", member.status);
  if (!["administrator", "creator"].includes(member.status)) {
    console.error("❌ bot 不是 admin(status=" + member.status + ")"); process.exit(1);
  }
  console.log("✅ bot 在群內且是 admin");

  // 4. bot API invite link(獨立驗證,與 MTProto link 不同)
  const botLink = await telegramCreateInviteLink(group.chatId, { name: "e2e-verify" });
  console.log("✅ bot API invite link:", botLink.invite_link);

  // 5. 入池(available)
  const pool = await addPoolGroup(group.chatId, { title: group.title, platform: "telegram" });
  if (!pool.ok) {
    console.error("⚠️ 入池失敗:", pool.reason, "(群組仍保留,可手動補)");
  } else {
    console.log("✅ 已入池 available, pool id:", pool.group?.id);
  }
  const stats = await getPoolStats();
  console.log("[e2e] pool stats:", JSON.stringify(stats));

  // 6. 群組資訊(最終證據)
  const chat = await telegramGetChat(group.chatId);
  console.log("════════ e2e 證據 ════════");
  console.log("群組名稱:", chat.title);
  console.log("chat id:", group.chatId);
  console.log("invite link:", group.inviteLink || botLink.invite_link);
  console.log("bot admin: ✅ (" + member.status + ")");
  console.log("入池: " + (pool.ok ? "✅ available" : "❌ " + pool.reason));
  console.log("═══════════════════════════");

  // 不需要關 db pool(腳本結束自動退出)
  process.exit(0);
}

main();
