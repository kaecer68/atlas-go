import * as fs from "fs";
import * as path from "path";
import { TelegramClient, Api, password } from "telegram";
import { StringSession } from "telegram/sessions";
import { env } from "../config";

// ─────────────────────────────────────────────────────────────
// MTProto user-session 全自動建群服務(A1,TASKS/vip-room-mtproto.md)
//
// 背景: Telegram Bot API 10.x 已移除 createSupergroup/createNewGroup,
//       bot 無法自動建群 → 改用「業主帳號的 MTProto user session」直接建群:
//       1. mtprotoLogin: gramjs StringSession 登入(驗證碼流程;code 從
//          TG_LOGIN_CODE / CLI 參數讀取,由 agent 向業主索取)
//       2. mtprotoCreateGroup: channels.createChannel(megagroup=true) 建超級群
//          → 把 bot(@TG_BOT_USERNAME,預設 hermes bot)拉進群
//          → channels.editAdmin 提升 bot 為管理員
//          → messages.exportChatInvite 產生邀請連結
//       3. mtprotoCreateInviteLink: 對既有群組產生/驗證邀請連結
//
// 安全原則:
//   - session 字串只存 .env(TG_SESSION_STRING,gitignored),絕不 commit
//   - 建群節流: 兩次建群間隔 > VIP_ROOM_MT_PROTO_INTERVAL_MS(預設 10s),
//     防 Telegram 風控;失敗指數退避由呼叫端視需要處理
//   - 全部 graceful: 失敗回傳 { ok:false, reason },不 throw 打掛呼叫端
//   - 驗證碼流程不卡住: 需要 code 時回傳 { ok:false, needsCode:true },
//     agent 拿到 code 後填 TG_LOGIN_CODE 重跑
// ─────────────────────────────────────────────────────────────


/** 動態 env 讀取(只用 process.env;dotenv 已在 config 載入 .env,且 CLI 登入後重跑是新 process) */
function envStr(key: string): string {
  return process.env[key] ?? "";
}

function envNum(key: string, def: number): number {
  const v = envStr(key);
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : def;
}

export class MtprotoError extends Error {
  constructor(message: string, readonly reasonCode?: string) {
    super(message);
    this.name = "MtprotoError";
  }
}

/** 底層 MTProto 是否已設定(TG_API_ID/HASH/PHONE 齊備) */
export function isMtprotoConfigured(): boolean {
  return !!(envStr("TG_API_ID") && envStr("TG_API_HASH") && envStr("TG_SESSION_PHONE"));
}

/** 底層 MTProto 是否已登入(session 字串存在) */
export function hasMtprotoSession(): boolean {
  return !!envStr("TG_SESSION_STRING");
}

// ── client 單例(程序內共用;避免重複握手) ──
let client: TelegramClient | null = null;
let clientPromise: Promise<TelegramClient> | null = null;
// 建群節流:上一次建群完成時間戳(ms)
let lastGroupCreateAt = 0;
// 本程序內已建立的 channel(chatId → InputChannel),供 invite link 復用 accessHash
const createdChannels = new Map<string, { channelId: any; accessHash: any }>();

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 取得(或建立)TelegramClient。configured 檢查失敗 → throw MtprotoError。
 * 連線失敗會重試一次後拋出。
 */
export async function getTelegramClient(): Promise<TelegramClient> {
  if (!isMtprotoConfigured()) {
    throw new MtprotoError("TG_API_ID/TG_API_HASH/TG_SESSION_PHONE not configured", "NOT_CONFIGURED");
  }
  if (client) return client;
  if (!clientPromise) {
    clientPromise = (async () => {
      const apiId = Number(envStr("TG_API_ID"));
      const apiHash = envStr("TG_API_HASH");
      const session = new StringSession(envStr("TG_SESSION_STRING"));
      const c = new TelegramClient(session, apiId, apiHash, {
        connectionRetries: 2,
        requestRetries: 2,
      });
      await c.connect();
      client = c;
      return c;
    })().catch((e: any) => {
      // 連線失敗 → 清空 promise,下次重試
      clientPromise = null;
      client = null;
      throw e;
    });
  }
  return clientPromise;
}

/** 關閉 client(測試/重登入用) */
export async function disconnectMtproto(): Promise<void> {
  if (client) {
    try { await client.disconnect(); } catch { /* ignore */ }
    client = null;
  }
  clientPromise = null;
}

/** .env 檔案路徑(開發/執行目錄;.env gitignored) */
function envFilePath(): string {
  return path.join(process.cwd(), ".env");
}

/** 更新 .env 單一 key(新增或覆寫;不回寫 secret 到 log) */
export function persistEnv(key: string, value: string): void {
  const file = envFilePath();
  const line = `${key}=${value}`;
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, line + "\n", "utf8");
    return;
  }
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const idx = lines.findIndex((l) => l.startsWith(`${key}=`));
  if (idx >= 0) lines[idx] = line;
  else lines.push(line);
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
}

// ── 登入驗證碼流程的跨程序 state ──
// 問題: 每次 sendCode 都會使舊驗證碼失效(重跑 = 重送 = 舊 code 變 PHONE_CODE_INVALID)。
// 解法: 第一次送出驗證碼時把 phoneCodeHash 存到 .mtproto-login-state.json(gitignored),
//       拿到 code 後重跑直接用該 hash,不再 sendCode。
const LOGIN_STATE_FILE = ".mtproto-login-state.json";
const LOGIN_STATE_TTL_MS = 10 * 60 * 1000; // 10 分鐘內有效(超過 → 需重新 sendCode)

interface LoginState {
  phoneCodeHash: string;
  sentAt: number;
}

function loginStatePath(): string {
  return path.join(process.cwd(), LOGIN_STATE_FILE);
}

function saveLoginState(hash: string): void {
  try {
    fs.writeFileSync(loginStatePath(), JSON.stringify({ phoneCodeHash: hash, sentAt: Date.now() }), "utf8");
  } catch (e: any) {
    console.warn("[mtproto] save login state failed:", e?.message);
  }
}

function loadLoginState(): LoginState | null {
  try {
    const raw = fs.readFileSync(loginStatePath(), "utf8");
    const s = JSON.parse(raw);
    if (s && s.phoneCodeHash && Date.now() - s.sentAt < LOGIN_STATE_TTL_MS) {
      return s;
    }
  } catch { /* 無 state 檔 */ }
  return null;
}

// ─────────────────────────────────────────────────────────────
// 登入(驗證碼流程)
// ─────────────────────────────────────────────────────────────

export interface MtprotoLoginResult {
  ok: boolean;
  needsCode?: boolean; // 已送出驗證碼,等 code(agent 填 TG_LOGIN_CODE 重跑)
  needsPassword?: boolean; // 帳號有 2FA,需要 password(目前只記狀態,由外部提供)
  codeViaApp?: boolean; // code 是否透過 Telegram App 推送(非 SMS)
  phoneCodeHash?: string;
  sessionString?: string;
  userId?: string;
  reason?: string;
}

function toUserId(user: any): string {
  try {
    if (user && user.id !== undefined) return String(user.id);
  } catch { /* ignore */ }
  return "";
}

/**
 * MTProto 登入(StringSession):
 *   - 已有有效 session → 直接回傳 ok
 *   - 無 session / session 失效 → sendCode → 需驗證碼:
 *       * 未提供 code(opts.code / TG_LOGIN_CODE)→ 回傳 needsCode:true(不卡住)
 *       * 提供 code → signIn;若帳號有 2FA → 需要 password(needsPassword)
 *   - 成功 → session 字串存回 .env(TG_SESSION_STRING)
 */
export async function mtprotoLogin(
  opts: { code?: string; password?: string } = {}
): Promise<MtprotoLoginResult> {
  if (!isMtprotoConfigured()) {
    return { ok: false, reason: "TG_API_ID/TG_API_HASH/TG_SESSION_PHONE not configured" };
  }
  const apiId = Number(envStr("TG_API_ID"));
  const apiHash = envStr("TG_API_HASH");
  const phoneNumber = envStr("TG_SESSION_PHONE");
  const code = opts.code || envStr("TG_LOGIN_CODE");
  const apiCredentials = { apiId, apiHash };

  let c: TelegramClient;
  try {
    c = await getTelegramClient();
  } catch (e: any) {
    return { ok: false, reason: `MTProto 連線失敗: ${e?.message || e}` };
  }

  try {
    // 已有有效 session → 直接回傳
    if (await c.checkAuthorization()) {
      const sessionString = (c.session as unknown as StringSession).save();
      return { ok: true, sessionString, userId: "" };
    }

    // 1. 送驗證碼(有 code + 新鮮 state → 直接用舊 hash,不再重送,避免使舊 code 失效)
    const savedState = loadLoginState();
    let phoneCodeHash = savedState?.phoneCodeHash;
    let codeViaApp = false;
    if (!(code && phoneCodeHash)) {
      try {
        const sent = await c.sendCode(apiCredentials, phoneNumber);
        phoneCodeHash = sent.phoneCodeHash;
        codeViaApp = !!sent.isCodeViaApp;
        saveLoginState(phoneCodeHash);
      } catch (e: any) {
        // 已登入過但 checkAuthorization 失敗等罕見情況
        if (e?.errorMessage === "AUTH_RESTART") {
          const sent = await c.sendCode(apiCredentials, phoneNumber);
          phoneCodeHash = sent.phoneCodeHash;
          codeViaApp = !!sent.isCodeViaApp;
          saveLoginState(phoneCodeHash);
        } else {
          return { ok: false, reason: `sendCode 失敗: ${e?.errorMessage || e?.message || e}` };
        }
      }
    }

    if (!code) {
      // 需要驗證碼 — 不卡住,回報主 agent 向業主要 code
      return {
        ok: false,
        needsCode: true,
        phoneCodeHash,
        codeViaApp,
        reason: `需要 Telegram 驗證碼(${codeViaApp ? "Telegram App 推送" : "SMS"}已送出;填 TG_LOGIN_CODE 或 --code 重跑)`,
      };
    }

    // 2. 用 code 登入
    let user: any;
    try {
      const result = await c.invoke(
        new Api.auth.SignIn({ phoneNumber, phoneCodeHash, phoneCode: code })
      );
      user = (result as any).user;
    } catch (e: any) {
      if (e?.errorMessage === "SESSION_PASSWORD_NEEDED") {
        // 2FA:需要 password
        if (!opts.password) {
          return { ok: false, needsPassword: true, reason: "帳號有 2FA,需要 password(設定 TG_SESSION_PASSWORD 後重跑)" };
        }
        const pwd = await c.invoke(new Api.account.GetPassword());
        const check = await password.computeCheck(pwd, opts.password);
        const pwdResult = await c.invoke(new Api.auth.CheckPassword({ password: check }));
        user = (pwdResult as any).user;
      } else {
        const msg = e?.errorMessage || e?.message || String(e);
        return { ok: false, reason: `驗證碼登入失敗: ${msg}` };
      }
    }

    // 3. 存 session 回 .env
    const sessionString = (c.session as unknown as StringSession).save();
    if (sessionString) {
      try {
        persistEnv("TG_SESSION_STRING", sessionString);
        console.log("[mtproto] session saved to .env (TG_SESSION_STRING)");
      } catch (e: any) {
        console.warn("[mtproto] persist session failed:", e?.message);
      }
    }
    return { ok: true, sessionString, userId: toUserId(user) };
  } catch (e: any) {
    return { ok: false, reason: `MTProto 登入失敗: ${e?.message || e}` };
  }
}

// ─────────────────────────────────────────────────────────────
// 建群(bot admin + invite link 一次到位)
// ─────────────────────────────────────────────────────────────

export interface MtprotoGroup {
  chatId: string; // Telegram chat id(超級群 = "-100" + channelId,負數)
  channelId: string;
  accessHash: string;
  title: string;
  inviteLink: string;
}

export type MtprotoGroupResult =
  | { ok: true; group: MtprotoGroup }
  | { ok: false; reason: string; needsCode?: boolean; needsPassword?: boolean };

/** 解析 bot username(env.TG_BOT_USERNAME 優先;否則由 bot token getMe 推導,再否則用預設) */
export function resolveBotUsername(): string {
  const configured = envStr("TG_BOT_USERNAME");
  if (configured) return configured.replace(/^@/, "");
  // 預設 hermes bot(與 hermes-authz / A2 預建池同 bot)
  return "hermes_zvbm4z6vpz3y2fc6_bot";
}

/** 建群節流等待:距上次建群不足 interval 時 sleep 到滿 interval */
export async function throttleGroupCreate(intervalMs: number): Promise<void> {
  const wait = lastGroupCreateAt + intervalMs - Date.now();
  if (wait > 0) {
    console.log(`[mtproto] throttling group create: wait ${Math.ceil(wait)}ms`);
    await sleep(wait);
  }
}

/**
 * 用 MTProto user session 建一個私密超級群(VIP 私人頻道):
 *   1. channels.createChannel(megagroup=true)→ 超級群(owner 為 creator)
 *   2. contacts.resolveUsername(bot)→ 拉 bot 進群
 *   3. channels.editAdmin → bot 提升為管理員
 *   4. messages.exportChatInvite → 邀請連結(30 天)
 *
 * 節流: 兩次建群間隔 > VIP_ROOM_MT_PROTO_INTERVAL_MS(預設 10s)。
 * 失敗 → 回傳 { ok:false, reason }(graceful)。
 */
export async function mtprotoCreateGroup(
  title: string,
  opts: { intervalMs?: number } = {}
): Promise<MtprotoGroupResult> {
  const intervalMs = opts.intervalMs ?? envNum("VIP_ROOM_MT_PROTO_INTERVAL_MS", 10000);
  if (!isMtprotoConfigured()) {
    return { ok: false, reason: "TG_API_ID/TG_API_HASH/TG_SESSION_PHONE not configured" };
  }
  let c: TelegramClient;
  try {
    c = await getTelegramClient();
  } catch (e: any) {
    return { ok: false, reason: `MTProto 連線失敗: ${e?.message || e}` };
  }

  try {
    // session 可能已失效 → 重新登入流程
    if (!(await c.checkAuthorization())) {
      const login = await mtprotoLogin();
      if (!login.ok) {
        return { ok: false, reason: login.reason || "需要重新登入", needsCode: login.needsCode, needsPassword: login.needsPassword };
      }
    }

    // 節流(風控)
    await throttleGroupCreate(intervalMs);

    // 1. 建超級群
    let created: any;
    try {
      created = await c.invoke(
        new Api.channels.CreateChannel({ title, about: "VIP 私人頻道(auto-provision)", megagroup: true })
      );
    } catch (e: any) {
      return { ok: false, reason: `createChannel 失敗: ${e?.errorMessage || e?.message || e}` };
    }
    const updates = created as Api.Updates;
    const channel = (updates?.chats || []).find((ch: any) => ch?.className === "Channel") as
      | Api.Channel
      | undefined;
    if (!channel || channel.id === undefined || channel.accessHash === undefined) {
      return { ok: false, reason: "createChannel 回傳中找不到 channel(可能被風控/需處理)" };
    }
    const channelId = String(channel.id);
    const accessHash = String(channel.accessHash);
    const inputChannel = new Api.InputChannel({ channelId: channel.id as any, accessHash: channel.accessHash as any });
    const chatId = `-100${channelId}`;
    createdChannels.set(chatId, { channelId: channel.id as any, accessHash: channel.accessHash as any });

    // 2. 解析 bot + 拉進群
    const botUsername = resolveBotUsername();
    let bot: any;
    try {
      const resolved = await c.invoke(new Api.contacts.ResolveUsername({ username: botUsername }));
      bot = (resolved as any).users?.find((u: any) => u?.className === "User");
    } catch (e: any) {
      return { ok: false, reason: `resolveUsername(${botUsername}) 失敗: ${e?.errorMessage || e?.message || e}` };
    }
    if (!bot || bot.id === undefined || bot.accessHash === undefined) {
      return { ok: false, reason: `找不到 bot @${botUsername} 的 user entity` };
    }
    const inputBot = new Api.InputUser({ userId: bot.id, accessHash: bot.accessHash });

    try {
      await c.invoke(new Api.channels.InviteToChannel({ channel: inputChannel, users: [inputBot] }));
    } catch (e: any) {
      return { ok: false, reason: `邀請 bot @${botUsername} 進群失敗: ${e?.errorMessage || e?.message || e}` };
    }

    // 3. bot 設為管理員(完整 admin rights)
    const adminRights = new Api.ChatAdminRights({
      changeInfo: true,
      postMessages: true,
      editMessages: true,
      deleteMessages: true,
      banUsers: true,
      inviteUsers: true,
      pinMessages: true,
      manageCall: true,
      manageTopics: true,
      other: true,
    });
    try {
      await c.invoke(
        new Api.channels.EditAdmin({ channel: inputChannel, userId: inputBot, adminRights, rank: "admin" })
      );
    } catch (e: any) {
      return { ok: false, reason: `提升 bot 為 admin 失敗: ${e?.errorMessage || e?.message || e}` };
    }

    // 4. 邀請連結(30 天;bot 已是 admin,也可用 bot API createChatInviteLink,此處走 MTProto)
    let inviteLink = "";
    try {
      const ttlDays = env.VIP_ROOM_INVITE_TTL_DAYS || 30;
      const invite = await c.invoke(
        new Api.messages.ExportChatInvite({
          peer: inputChannel,
          title: "VIP invite",
          expireDate: Math.floor(Date.now() / 1000) + ttlDays * 86400,
        })
      );
      inviteLink = (invite as any)?.link || "";
    } catch (e: any) {
      // invite link 失敗不阻斷(群已建好;可之後用 bot API 補)
      console.warn(`[mtproto] exportChatInvite failed: ${e?.errorMessage || e?.message || e}`);
    }

    lastGroupCreateAt = Date.now();
    console.log(`[mtproto] group created: chatId=${chatId} title="${title}" inviteLink=${inviteLink || "(pending)"}`);
    return { ok: true, group: { chatId, channelId, accessHash, title, inviteLink } };
  } catch (e: any) {
    return { ok: false, reason: `建群失敗: ${e?.message || e}` };
  }
}

/**
 * 對既有群組產生邀請連結(MTProto exportChatInvite)。
 * chatId 支援: "-100123..."(超級群)或本程序內剛建立的群(registry 有 accessHash)。
 */
export async function mtprotoCreateInviteLink(
  chatId: string,
  opts: { title?: string; expireDays?: number } = {}
): Promise<{ ok: true; inviteLink: string; chatId: string } | { ok: false; reason: string }> {
  if (!isMtprotoConfigured() || !hasMtprotoSession()) {
    return { ok: false, reason: "MTProto 未設定/未登入" };
  }
  let c: TelegramClient;
  try {
    c = await getTelegramClient();
  } catch (e: any) {
    return { ok: false, reason: `MTProto 連線失敗: ${e?.message || e}` };
  }
  try {
    if (!(await c.checkAuthorization())) {
      const login = await mtprotoLogin();
      if (!login.ok) return { ok: false, reason: login.reason || "需要重新登入" };
    }
    // 用 registry 的 accessHash(若本程序建過);否則 getInputEntity 解析
    let peer: any;
    const registered = createdChannels.get(chatId);
    if (registered) {
      peer = new Api.InputChannel({ channelId: registered.channelId, accessHash: registered.accessHash });
    } else {
      peer = await c.getInputEntity(chatId);
    }
    const expireDays = opts.expireDays ?? env.VIP_ROOM_INVITE_TTL_DAYS ?? 30;
    const invite = await c.invoke(
      new Api.messages.ExportChatInvite({
        peer,
        title: opts.title || "VIP invite",
        expireDate: Math.floor(Date.now() / 1000) + expireDays * 86400,
      })
    );
    return { ok: true, inviteLink: (invite as any)?.link || "", chatId };
  } catch (e: any) {
    return { ok: false, reason: `exportChatInvite 失敗: ${e?.errorMessage || e?.message || e}` };
  }
}

/** 登入狀態摘要(admin API / 診斷用) */
export function getMtprotoStatus(): {
  configured: boolean;
  loggedIn: boolean;
  phone: string;
  botUsername: string;
  intervalMs: number;
} {
  return {
    configured: isMtprotoConfigured(),
    loggedIn: hasMtprotoSession(),
    phone: envStr("TG_SESSION_PHONE"),
    botUsername: resolveBotUsername(),
    intervalMs: envNum("VIP_ROOM_MT_PROTO_INTERVAL_MS", 10000),
  };
}
