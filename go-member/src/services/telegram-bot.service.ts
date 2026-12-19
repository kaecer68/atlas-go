import { env } from "../config";

// ─────────────────────────────────────────────────────────────
// Telegram Bot API client(輕量 fetch 封裝,零額外依賴)
//
// 用途:VIP 私人頻道生命週期(createSupergroup → invite link → 通知)。
// 只用「外送」呼叫(sendMessage / createSupergroup / createInviteLink),
// 不跑 getUpdates(long polling)— 避免與 hermes gateway 的 bot 衝突。
// 同 token 可同時有多個 client 做外送呼叫(Telegram 只對 getUpdates 有單一 consumer 限制)。
//
// 全部呼叫 graceful:throw TelegramApiError,由呼叫端(vip-room.service)決定
// 是否降級/記錄,絕不讓 bot 錯誤打掛 go-member。
// ─────────────────────────────────────────────────────────────

export class TelegramApiError extends Error {
  constructor(message: string, readonly method?: string, readonly httpStatus?: number) {
    super(message);
    this.name = "TelegramApiError";
  }
}

/** Bot 是否已設定(TELEGRAM_BOT_TOKEN 存在) */
export function isTelegramBotConfigured(): boolean {
  return !!env.TELEGRAM_BOT_TOKEN;
}

/**
 * VIP 房專用 bot token（2026-09-22 角色分離，見 docs/VIP-ROOM-SSOT.md §7）。
 *   - `TELEGRAM_BOT_TOKEN`     = 公開服務窗口 bot（所有公開群組）
 *   - `VIP_TELEGRAM_BOT_TOKEN` = VIP 房管理 bot（私人房間的邀請／通知／身分確認）
 * 未設時沿用公開窗口 token（相容舊行為）。
 */
export function vipTelegramToken(): string {
  return env.VIP_TELEGRAM_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN || "";
}

/** VIP 房 bot 是否可用（未設專用 token 時＝公開窗口 token 可用即可） */
export function isVipTelegramBotConfigured(): boolean {
  return !!vipTelegramToken();
}

/** 底層 Bot API 呼叫(全部 POST JSON;回傳 data.result) */
export async function telegramCall<T>(
  method: string,
  params: Record<string, unknown> = {},
  token?: string
): Promise<T> {
  const tk = token || env.TELEGRAM_BOT_TOKEN;
  if (!tk) {
    throw new TelegramApiError("TELEGRAM_BOT_TOKEN not configured", method);
  }
  const base = env.TELEGRAM_API_BASE || "https://api.telegram.org";
  const url = `${base}/bot${tk}/${method}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
  } catch (e: any) {
    throw new TelegramApiError(`Telegram API ${method} network error: ${e.message}`, method);
  }
  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new TelegramApiError(`Telegram API ${method} returned non-JSON (HTTP ${res.status})`, method, res.status);
  }
  if (!data.ok) {
    throw new TelegramApiError(
      `Telegram API ${method} failed: ${data.description || `HTTP ${res.status}`}`,
      method,
      res.status
    );
  }
  return data.result as T;
}

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: string;
  title?: string;
  username?: string;
}

export interface TelegramInviteLink {
  invite_link: string;
  creator: TelegramUser;
  is_primary: boolean;
  is_revoked: boolean;
  expire_date?: number;
  member_limit?: number;
}

export interface TelegramMessage {
  message_id: number;
  chat: { id: number; type: string };
  date: number;
  text?: string;
}

/** 驗證 token(健康檢查/e2e 用) */
export function telegramGetMe(token?: string): Promise<TelegramUser> {
  return telegramCall<TelegramUser>("getMe", {}, token);
}

/**
 * 建立私人超級群組(VIP 頻道)。
 * bot 是 creator → 自動為 admin,可直接建 invite link。
 */
export function telegramCreateSupergroup(title: string, token?: string): Promise<TelegramChat> {
  return telegramCall<TelegramChat>("createSupergroup", { title }, token);
}

/**
 * 把 bot 提升為 admin(保險起見;自建頻道時通常已是 admin,
 * 若 Telegram 回「already promoted」類錯誤則忽略)。
 */
export async function telegramPromoteSelf(chatId: number | string, token?: string): Promise<void> {
  const botId = (token || env.TELEGRAM_BOT_TOKEN) ? await telegramGetMe(token).then((me) => me.id) : 0;
  try {
    await telegramCall("promoteChatMember", {
      chat_id: chatId,
      user_id: botId,
      can_post_messages: true,
      can_edit_messages: true,
      can_delete_messages: true,
      can_invite_users: true,
      can_restrict_members: true,
      can_pin_messages: true,
      can_manage_chat: true,
    }, token);
  } catch (e: any) {
    // 已是 admin / 不支援的權限 → 忽略(不阻斷流程)
    console.log(`[telegram] promoteSelf skip (${e.message})`);
  }
}

/** 建立 invite link(私人頻道邀請連結;expire 可選) */
export function telegramCreateInviteLink(
  chatId: number | string,
  options: { name?: string; expireDate?: number; memberLimit?: number } = {},
  token?: string
): Promise<TelegramInviteLink> {
  const params: Record<string, unknown> = { chat_id: chatId };
  if (options.name) params.name = options.name;
  if (options.expireDate) params.expire_date = options.expireDate;
  if (options.memberLimit) params.member_limit = options.memberLimit;
  return telegramCall<TelegramInviteLink>("createChatInviteLink", params, token);
}

/** 私訊(給 user 的邀請連結通知;需 user 曾對 bot 按過 /start 才能送達) */
export function telegramSendMessage(
  chatId: number | string,
  text: string,
  options: { parseMode?: "HTML" | "MarkdownV2" } = {},
  token?: string
): Promise<TelegramMessage> {
  const params: Record<string, unknown> = { chat_id: chatId, text };
  if (options.parseMode) params.parse_mode = options.parseMode;
  return telegramCall<TelegramMessage>("sendMessage", params, token);
}

/** 查頻道資訊(e2e 驗證用) */
export function telegramGetChat(chatId: number | string, token?: string): Promise<TelegramChat> {
  return telegramCall<TelegramChat>("getChat", { chat_id: chatId }, token);
}

export interface TelegramChatMember {
  status: string;
  user?: TelegramUser;
}

/** 查某 member 在頻道的狀態(驗證 bot 是否 admin 用) */
export function telegramGetChatMember(
  chatId: number | string,
  userId: number | string,
  token?: string
): Promise<TelegramChatMember> {
  return telegramCall<TelegramChatMember>("getChatMember", { chat_id: chatId, user_id: userId }, token);
}

/** 查 bot 在頻道的 member 狀態(e2e 驗證用) */
export function telegramGetChatMemberCount(chatId: number | string, token?: string): Promise<number> {
  return telegramCall<number>("getChatMemberCount", { chat_id: chatId }, token);
}
