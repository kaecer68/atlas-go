import nodemailer from "nodemailer";
import { env } from "../config/index";

/**
 * HTML 郵件轉義(審計 P2-8):申請人/用戶可控欄位進 HTML 前一律 escape,
 * 防止在寄給 admin 的通知信中注入 HTML/釣魚連結。
 */
export function escapeHtml(s: unknown): string {
  if (s === null || s === undefined) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

let transporter: nodemailer.Transporter | null = null;

function getTransporter(): nodemailer.Transporter {
  if (transporter) return transporter;

  // ── 2026-09-23 事故護欄 ──────────────────────────────────────
  // 事件：在生產機（Mac Mini）上跑 `make ci-full`（含整合測試 + smoke）時，
  // 程序載入真實 .env（smtp.gmail.com / SMTP_USER=kaecer@gmail.com）→ 測試與
  // smoke 真的寄出信件：每個測試案例一封「申請通知」給 admin，welcome 信寄到
  // ci-full-<ts>@example.com 再被 Gmail 退信（退信回到寄件者）→ 一分鐘 100+ 封。
  // 教訓：repo 的 CI/測試**永遠不得**產生真實副作用。
  // 關閉方式：CI/測試環境 export EMAIL_DISABLED=1（scripts/ci-full.sh 已強制設定）。
  const emailDisabled =
    process.env.EMAIL_DISABLED === "1" || process.env.NODE_ENV === "test";

  if (emailDisabled || !env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) {
    const devTransporter = {
      sendMail: async (options: nodemailer.SendMailOptions) => {
        const text = typeof options.text === "string" ? options.text : "";
        console.log("[EMAIL] Would send email:", {
          to: options.to,
          subject: options.subject,
          text: text.slice(0, 200),
        });
        return { messageId: "dev-mode" };
      },
    };
    return devTransporter as unknown as nodemailer.Transporter;
  }

  transporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_PORT === 465,
    auth: {
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
    },
  });

  return transporter;
}

/**
 * SMTP 是否已完整設定。未設定時 nodemailer 會走 dev fallback(只 console.log,
 * 信件不會真的寄出)— 忘記密碼等需要收信的流程在 dev 用此判斷提供替代驗證路徑。
 */
export function isSmtpConfigured(): boolean {
  // EMAIL_DISABLED=1 / test 環境一律視為「未設定」→ 呼叫端走替代驗證路徑，
  // 不會誤以為能寄信（與 getTransporter 的 dev stub 行為一致）。
  if (process.env.EMAIL_DISABLED === "1" || process.env.NODE_ENV === "test") return false;
  return !!(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS);
}

export async function sendVerificationEmail(to: string, token: string): Promise<void> {
  const verificationUrl = `${env.BASE_URL}/api/v1/auth/verify-email?token=${token}`;
  const transporter = getTransporter();

  await transporter.sendMail({
    from: env.EMAIL_FROM,
    to,
    subject: "驗證您的 Goluck 帳戶",
    text: `歡迎加入 Goluck！\n\n請點擊以下連結驗證您的電子郵件地址：\n${verificationUrl}\n\n此連結將在 72 小時後過期。\n\n如果您沒有註冊 Goluck 帳戶，請忽略此郵件。`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2>歡迎加入 Goluck！</h2>
        <p>請點擊以下連結驗證您的電子郵件地址：</p>
        <a href="${verificationUrl}" style="display: inline-block; padding: 12px 24px; background-color: #c9a84c; color: white; text-decoration: none; border-radius: 4px;">驗證電子郵件</a>
        <p>或複製以下連結到瀏覽器：</p>
        <p>${verificationUrl}</p>
        <p>此連結將在 72 小時後過期。</p>
        <p>如果您沒有註冊 Goluck 帳戶，請忽略此郵件。</p>
      </div>
    `,
  });
}

export async function sendWelcomeEmail(to: string): Promise<void> {
  const transporter = getTransporter();

  await transporter.sendMail({
    from: env.EMAIL_FROM,
    to,
    subject: "歡迎來到 Goluck！",
    text: `恭喜！您的帳戶已驗證成功。\n\n立即開始探索：\n${env.BASE_URL}\n\n如有任何問題，歡迎回覆此郵件。`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2>恭喜！</h2>
        <p>您的帳戶已驗證成功。</p>
        <a href="${env.BASE_URL}" style="display: inline-block; padding: 12px 24px; background-color: #c9a84c; color: white; text-decoration: none; border-radius: 4px;">前往 Goluck</a>
        <p>如有任何問題，歡迎回覆此郵件。</p>
      </div>
    `,
  });
}

export async function sendPasswordResetEmail(to: string, token: string): Promise<void> {
  // 2026-08-24 UI audit P3：reset 連結指向前端頁面（原本直指 POST API 端點，點擊會出錯）
  const resetUrl = `${env.BASE_URL}/reset-password?token=${token}`;
  const transporter = getTransporter();

  await transporter.sendMail({
    from: env.EMAIL_FROM,
    to,
    subject: "重置您的 Goluck 密碼",
    text: `我們收到了您的密碼重置請求。\n\n點擊以下連結設定新密碼：\n${resetUrl}\n\n此連結將在 1 小時後過期。\n\n如果您沒有請求重置密碼，請忽略此郵件。`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2>重置密碼</h2>
        <p>我們收到了您的密碼重置請求。</p>
        <a href="${resetUrl}" style="display: inline-block; padding: 12px 24px; background-color: #c9a84c; color: white; text-decoration: none; border-radius: 4px;">設定新密碼</a>
        <p>此連結將在 1 小時後過期。</p>
        <p>如果您沒有請求重置密碼，請忽略此郵件。</p>
      </div>
    `,
  });
}


export interface ApplicationSubmittedContext {
  applicantEmail: string;
  applicantName: string | null;
  phone?: string | null;
  gender?: string | null;
}

export async function sendApplicationSubmittedEmail(
  to: string,
  ctx: ApplicationSubmittedContext
): Promise<void> {
  const transporter = getTransporter();
  const reviewUrl = `${env.BASE_URL}/admin/applications`;

  await transporter.sendMail({
    from: env.EMAIL_FROM,
    to,
    subject: `[申請通知] ${ctx.applicantEmail} 申請接入 atlas-mcp`,
    text: [
      `新的 atlas-mcp 申請:`,
      ``,
      `Email: ${ctx.applicantEmail}`,
      `顯示名稱: ${ctx.applicantName || "(未填)"}`,
      `電話: ${ctx.phone || "(未填)"}`,
      `性別: ${ctx.gender || "(未填)"}`,
      ``,
      `請到後台審核:${reviewUrl}`,
    ].join("\n"),
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2>新的 atlas-mcp 申請</h2>
        <table style="border-collapse: collapse; margin: 16px 0;">
          <tr><td style="padding: 4px 12px;"><strong>Email</strong></td><td>${escapeHtml(ctx.applicantEmail)}</td></tr>
          <tr><td style="padding: 4px 12px;"><strong>顯示名稱</strong></td><td>${escapeHtml(ctx.applicantName || "(未填)")}</td></tr>
          <tr><td style="padding: 4px 12px;"><strong>電話</strong></td><td>${escapeHtml(ctx.phone || "(未填)")}</td></tr>
          <tr><td style="padding: 4px 12px;"><strong>性別</strong></td><td>${escapeHtml(ctx.gender || "(未填)")}</td></tr>
        </table>
        <a href="${reviewUrl}" style="display: inline-block; padding: 12px 24px; background-color: #c9a84c; color: white; text-decoration: none; border-radius: 4px;">前往後台審核</a>
      </div>
    `,
  });
}

export async function sendApplicationApprovedEmail(
  to: string,
  applicantName: string | null
): Promise<void> {
  const transporter = getTransporter();
  const loginUrl = `${env.BASE_URL}/api/v1/auth/login`;

  await transporter.sendMail({
    from: env.EMAIL_FROM,
    to,
    subject: "歡迎加入 ATLAS-GO!",
    text: [
      `${applicantName || "您好"},`,
      ``,
      `歡迎加入 ATLAS-GO 會員!您的帳號已立即啟用,現在可以登入:`,
      `${loginUrl}`,
      ``,
      `登入後,您可以從 https://atlas.goluck.uk/client/home 取得 atlas-mcp 接入 token,開始使用台股觀測工具。`,
      ``,
      `如有問題,請回覆此郵件。`,
    ].join("\n"),
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2>歡迎加入 ATLAS-GO 🎉</h2>
        <p>${escapeHtml(applicantName || "您好")},</p>
        <p>您的帳號已立即啟用,現在可以使用以下連結登入:</p>
        <a href="${loginUrl}" style="display: inline-block; padding: 12px 24px; background-color: #c9a84c; color: white; text-decoration: none; border-radius: 4px;">立即登入</a>
        <p style="margin-top: 16px;">登入後,您可以從 <a href="https://atlas.goluck.uk/client/home">https://atlas.goluck.uk/client/home</a> 取得 atlas-mcp 接入 token,開始使用台股觀測工具。</p>
      </div>
    `,
  });
}

export async function sendApplicationRejectedEmail(
  to: string,
  applicantName: string | null,
  reason: string
): Promise<void> {
  const transporter = getTransporter();

  await transporter.sendMail({
    from: env.EMAIL_FROM,
    to,
    subject: "您的 atlas-mcp 申請審核結果",
    text: [
      `${applicantName || "您好"},`,
      ``,
      `很抱歉,您的 atlas-mcp 接入申請未通過審核。`,
      ``,
      `原因:${reason}`,
      ``,
      `如需重新申請或有任何疑問,請回覆此郵件。`,
    ].join("\n"),
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2>申請未通過</h2>
        <p>${escapeHtml(applicantName || "您好")},</p>
        <p>很抱歉,您的 atlas-mcp 接入申請未通過審核。</p>
        <p><strong>原因:</strong></p>
        <blockquote style="background: #f5f5f5; padding: 12px; border-left: 4px solid #c9a84c;">${escapeHtml(reason)}</blockquote>
        <p>如需重新申請或有任何疑問,請回覆此郵件。</p>
      </div>
    `,
  });
}

export async function sendMembershipExpiryReminder(
  to: string,
  name: string | null,
  tier: string,
  expiresAt: Date
): Promise<void> {
  const renewalUrl = `${env.BASE_URL}/dashboard`;
  const tierLabel: Record<string, string> = { basic: "基本會員", pro: "專業會員" };
  const label = tierLabel[tier] || tier;
  const expiryDate = expiresAt.toLocaleDateString("zh-TW");
  const recipient = name || "會員";

  const transporter = getTransporter();

  await transporter.sendMail({
    from: env.EMAIL_FROM,
    to,
    subject: "您的 Goluck 會員即將到期",
    text: [
      `親愛的 ${recipient}，`,
      ``,
      `您的 ${label} 將於 ${expiryDate} 到期。`,
      `為確保服務不中斷，請在到期前前往以下連結續費：`,
      `${renewalUrl}`,
      ``,
      `如有任何問題，歡迎回覆此郵件。`,
    ].join("\n"),
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2>會員到期提醒</h2>
        <p>親愛的 ${escapeHtml(recipient)}，</p>
        <p>您的 <strong>${escapeHtml(label)}</strong> 將於 <strong>${escapeHtml(expiryDate)}</strong> 到期。</p>
        <p>為確保服務不中斷，請在到期前完成續費：</p>
        <a href="${renewalUrl}" style="display: inline-block; padding: 12px 24px; background-color: #c9a84c; color: white; text-decoration: none; border-radius: 4px;">立即續費</a>
        <p style="margin-top: 16px;">如有任何問題，歡迎回覆此郵件。</p>
      </div>
    `,
  });
}

// ─────────────────────────────────────────────────────────────
// VIP 私人頻道通知(docs/vip-room.md §2.1:開通後 Email 通知)
// ─────────────────────────────────────────────────────────────
const TIER_LABEL: Record<string, string> = { pro: "黃金會員", platinum: "尊榮會員" };

/**
 * 綁定邀請信（2026-09-22）：把「一鍵綁定」deep link 寄到會員註冊信箱。
 * 用途：管理員在後台按一下即可把連結寄給會員，不需要自己辨識/轉貼給對方。
 */
export async function sendBindInviteEmail(
  to: string,
  name: string | null,
  deepLink: string,
  expiresAt?: string,
  platformLabel = "Telegram"
): Promise<void> {
  const recipient = name || "會員";
  const transporter = getTransporter();
  const expiryLine = expiresAt
    ? `此連結為一次性且短效（${new Date(expiresAt).toLocaleString("zh-TW")} 前有效），過期請在會員中心重新產生。`
    : "此連結為一次性且短效，過期請在會員中心重新產生。";

  await transporter.sendMail({
    from: env.EMAIL_FROM,
    to,
    subject: `請完成 ${platformLabel} 綁定，才能使用 VIP 私人頻道`,
    text: [
      `親愛的 ${recipient}，`,
      ``,
      `我們已為您開通會員權益。請完成 ${platformLabel} 綁定，系統才能把您加入對應的私人頻道並啟用機器人回覆。`,
      ``,
      `綁定方式（點一下即可）：`,
      deepLink,
      ``,
      expiryLine,
      ``,
      `若您不是本人操作，請忽略本信並聯繫客服。`,
      ``,
      `ATLAS-GO 會員中心`,
    ].join("\n"),
    html: `
      <p>親愛的 ${escapeHtml(recipient)}，</p>
      <p>我們已為您開通會員權益。請完成 <b>${escapeHtml(platformLabel)}</b> 綁定，系統才能把您加入對應的私人頻道並啟用機器人回覆。</p>
      <p><a href="${escapeHtml(deepLink)}" style="display:inline-block;padding:10px 18px;background:#f59e0b;color:#111;border-radius:6px;text-decoration:none;font-weight:600;">點此完成 ${escapeHtml(platformLabel)} 綁定</a></p>
      <p style="font-size:13px;color:#666;">${escapeHtml(expiryLine)}</p>
      <p style="font-size:13px;color:#666;">若您不是本人操作，請忽略本信並聯繫客服。</p>
      <p style="font-size:13px;color:#666;">ATLAS-GO 會員中心</p>
    `,
  });
}

export async function sendVipRoomReadyEmail(
  to: string,
  name: string | null,
  inviteLink: string,
  tier: string,
  platform: "telegram" | "discord" = "telegram"
): Promise<void> {
  const recipient = name || "會員";
  const label = TIER_LABEL[tier] || tier;
  const platformLabel = platform === "telegram" ? "Telegram" : "Discord";
  const transporter = getTransporter();

  await transporter.sendMail({
    from: env.EMAIL_FROM,
    to,
    subject: `您的 ${label} VIP 私人頻道已開通 🎉`,
    text: [
      `親愛的 ${recipient}，`,
      ``,
      `恭喜！您的 ${escapeHtml(label)} 權益已開通，我們已為您建立 ${platformLabel} VIP 私人頻道。`,
      ``,
      `點擊以下連結加入您的 VIP 頻道（邀請連結 30 天內有效）：`,
      inviteLink,
      ``,
      `加入後，您可以在頻道內 @atlas-bot 直接提問，享有完整查詢工具。`,
      ``,
      `如有任何問題，歡迎回覆此郵件。`,
    ].join("\n"),
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2>${escapeHtml(label)} VIP 私人頻道已開通 🎉</h2>
        <p>親愛的 ${escapeHtml(recipient)}，</p>
        <p>恭喜！您的 <strong>${escapeHtml(label)}</strong> 權益已開通，我們已為您建立 <strong>${escapeHtml(platformLabel)} VIP 私人頻道</strong>。</p>
        <p>點擊以下按鈕加入您的 VIP 頻道（邀請連結 30 天內有效）：</p>
        <a href="${inviteLink}" style="display: inline-block; padding: 12px 24px; background-color: #c9a84c; color: white; text-decoration: none; border-radius: 4px;">加入 VIP 頻道</a>
        <p style="margin-top: 16px;">或複製連結：<br/>${inviteLink}</p>
        <p>加入後，您可以在頻道內 @atlas-bot 直接提問，享有完整查詢工具。</p>
        <p style="margin-top: 16px;">如有任何問題，歡迎回覆此郵件。</p>
      </div>
    `,
  });
}

export async function sendVipRoomExpiredEmail(
  to: string,
  name: string | null,
  tier: string
): Promise<void> {
  const recipient = name || "會員";
  const label = TIER_LABEL[tier] || tier;
  const renewalUrl = `${env.BASE_URL}/dashboard`;
  const transporter = getTransporter();

  await transporter.sendMail({
    from: env.EMAIL_FROM,
    to,
    subject: `您的 ${label} VIP 私人頻道將於 30 天後關閉`,
    text: [
      `親愛的 ${recipient}，`,
      ``,
      `您的 ${label} 會籍已到期/降級，您的 VIP 私人頻道將保留 30 天（供您下載對話紀錄），之後自動關閉。`,
      ``,
      `若您續費恢復 ${label} 會籍，VIP 頻道將立即恢復使用。`,
      `${renewalUrl}`,
      ``,
      `如有任何問題，歡迎回覆此郵件。`,
    ].join("\n"),
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2>VIP 私人頻道即將關閉</h2>
        <p>親愛的 ${escapeHtml(recipient)}，</p>
        <p>您的 <strong>${escapeHtml(label)}</strong> 會籍已到期/降級，您的 VIP 私人頻道將保留 <strong>30 天</strong>（供您下載對話紀錄），之後自動關閉。</p>
        <p>若您續費恢復 ${escapeHtml(label)} 會籍，VIP 頻道將立即恢復使用：</p>
        <a href="${renewalUrl}" style="display: inline-block; padding: 12px 24px; background-color: #c9a84c; color: white; text-decoration: none; border-radius: 4px;">前往續費</a>
        <p style="margin-top: 16px;">如有任何問題，歡迎回覆此郵件。</p>
      </div>
    `,
  });
}
