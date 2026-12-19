import { env } from "../config";

// ─────────────────────────────────────────────────────────────
// Discord Bot API client(輕量 fetch 封裝,零額外依賴)
//
// 用途:VIP 私人頻道生命週期(Discord 版,2026-08-20 業主指示雙平台)。
//   - getChannelInfo: 驗證 bot 在該 server + 頻道存在
//   - createChannelInvite: 建頻道邀請(需 bot 有 Create Instant Invite 權限)
//   - sendDm: bot 私訊通知(需 user 與 bot 有共同 server)
//
// 只做「外送」呼叫(讀頻道 / 建邀請 / 私訊),不跑 Gateway(websocket)—
// 與 hermes gateway 的 Discord bot 連線不衝突(各自獨立 connection)。
//
// 全部呼叫 graceful:throw DiscordApiError,由呼叫端(vip-room.service)決定
// 是否降級/記錄,絕不讓 bot 錯誤打掛 go-member。
// ─────────────────────────────────────────────────────────────

export class DiscordApiError extends Error {
  constructor(message: string, readonly method?: string, readonly httpStatus?: number) {
    super(message);
    this.name = "DiscordApiError";
  }
}

/** Bot 是否已設定(DISCORD_BOT_TOKEN 存在) */
export function isDiscordBotConfigured(): boolean {
  return !!env.DISCORD_BOT_TOKEN;
}

/** 底層 Discord API 呼叫(REST v10;回傳 data 或 undefined for 204) */
export async function discordCall<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  options: { body?: unknown } = {}
): Promise<T> {
  if (!isDiscordBotConfigured()) {
    throw new DiscordApiError("DISCORD_BOT_TOKEN not configured", method + " " + path);
  }
  const base = env.DISCORD_API_BASE || "https://discord.com/api/v10";
  const url = `${base}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch (e: any) {
    throw new DiscordApiError(`Discord API ${method} ${path} network error: ${e.message}`, method + " " + path);
  }
  if (res.status === 204) return undefined as T;
  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new DiscordApiError(`Discord API ${method} ${path} returned non-JSON (HTTP ${res.status})`, method + " " + path, res.status);
  }
  if (!res.ok) {
    // Discord error shape: { code, message }; 403 → 缺權限, 404 → 不存在/無權
    const desc = data?.message ? `${data.message}${data.code ? ` (code ${data.code})` : ""}` : `HTTP ${res.status}`;
    throw new DiscordApiError(`Discord API ${method} ${path} failed: ${desc}`, method + " " + path, res.status);
  }
  return data as T;
}

export interface DiscordUser {
  id: string;
  username: string;
  bot: boolean;
}

export interface DiscordChannel {
  id: string;
  type: number; // 0 text / 2 voice / 15 forum 等
  guild_id?: string;
  name?: string;
  topic?: string | null;
}

export interface DiscordInvite {
  code: string;
  channel: { id: string; name?: string };
  expires_at?: string | null;
  max_uses?: number;
}

export interface DiscordMessage {
  id: string;
  channel_id: string;
  content?: string;
}

/** 驗證 token(健康檢查/e2e 用) */
export function discordGetMe(): Promise<DiscordUser> {
  return discordCall<DiscordUser>("GET", "/users/@me");
}

/**
 * 查頻道資訊(驗證 bot 在該 server + 頻道存在)。
 * bot 不在該 server → Discord 回 404(視同不存在)。
 */
export function discordGetChannelInfo(channelId: string): Promise<DiscordChannel> {
  return discordCall<DiscordChannel>("GET", `/channels/${channelId}`);
}

/**
 * 建立頻道邀請(私人頻道邀請;需 bot 有「建立邀請 Create Instant Invite」權限,
 * 無權限 → Discord 回 403,呼叫端記 lastError)。
 * 回傳完整 invite URL: https://discord.gg/{code}
 */
export async function discordCreateChannelInvite(
  channelId: string,
  options: { maxAgeSeconds?: number; maxUses?: number } = {}
): Promise<string> {
  const body: Record<string, unknown> = {};
  // max_age 0 = 永不過期(會員制頻道);max_uses 0 = 無限次
  body.max_age = options.maxAgeSeconds ?? 0;
  body.max_uses = options.maxUses ?? 0;
  const invite = await discordCall<DiscordInvite>("POST", `/channels/${channelId}/invites`, { body });
  return `https://discord.gg/${invite.code}`;
}

/**
 * bot 私訊通知(需 user 與 bot 有共同 server 且 user 允許 bot DM)。
 * 兩段式: 建 DM channel → 送訊息。
 */
export async function discordSendDm(userDiscordId: string, text: string): Promise<DiscordMessage> {
  const dm = await discordCall<DiscordChannel>("POST", `/users/${userDiscordId}/channels`, {
    body: { recipient_id: userDiscordId },
  });
  return discordCall<DiscordMessage>("POST", `/channels/${dm.id}/messages`, {
    body: { content: text },
  });
}
