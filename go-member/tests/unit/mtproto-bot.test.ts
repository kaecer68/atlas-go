import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ─────────────────────────────────────────────────────────────
// mtproto-bot.service 單元測試(gramjs `telegram` 整包 mock)
//
// 驗證:
//   - isMtprotoConfigured / hasMtprotoSession / resolveBotUsername
//   - mtprotoLogin: 需要 code(needsCode)、登入成功存 session、2FA
//   - mtprotoCreateGroup: 建群 → 拉 bot → 設 admin → invite link(節流)
//   - persistEnv: .env 寫入
// ─────────────────────────────────────────────────────────────

// ── mock gramjs `telegram` 與 `telegram/sessions` ──
const mocks = vi.hoisted(() => {
  const invokeCalls: { request: any }[] = [];
  let authorized = false;

  class FakeTelegramClient {
    session = { save: () => "FAKE_SESSION_STRING" };
    apiId: number;
    apiHash: string;
    constructor(session: any, apiId: number, apiHash: string) {
      this.apiId = apiId;
      this.apiHash = apiHash;
    }
    async connect() {}
    async disconnect() {}
    async checkAuthorization() {
      return authorized;
    }
    async sendCode(_creds: any, _phone: string) {
      return { phoneCodeHash: "FAKE_PHONE_CODE_HASH", isCodeViaApp: true };
    }
    async invoke(request: any) {
      invokeCalls.push({ request });
      const cls = request?.className || "";
      if (cls === "auth.SignIn") {
        return { user: { id: 123456789n, firstName: "Owner" } };
      }
      if (cls === "channels.CreateChannel") {
        return {
          chats: [{ className: "Channel", id: 987654321n, accessHash: 555n, title: request.title }],
        };
      }
      if (cls === "contacts.ResolveUsername") {
        return { users: [{ className: "User", id: 8978782168n, accessHash: 777n, username: "hermes_zvbm4z6vpz3y2fc6_bot" }] };
      }
      if (cls === "channels.InviteToChannel") return { updates: [] };
      if (cls === "channels.EditAdmin") return { updates: [] };
      if (cls === "messages.ExportChatInvite") {
        return { link: "https://t.me/+FAKEINVITE" };
      }
      return {};
    }
    async getInputEntity(chatId: string) {
      return { chatId };
    }
    static _invokeCalls() {
      return invokeCalls;
    }
    static _setAuthorized(v: boolean) {
      authorized = v;
    }
  }

  const Api = {
    auth: {
      SignIn: class {
        className = "auth.SignIn";
        constructor(public args: any) {}
      },
      CheckPassword: class {
        className = "auth.CheckPassword";
        constructor(public args: any) {}
      },
    },
    account: {
      GetPassword: class {
        className = "account.GetPassword";
      },
    },
    channels: {
      CreateChannel: class {
        className = "channels.CreateChannel";
        constructor(public args: any) {}
      },
      InviteToChannel: class {
        className = "channels.InviteToChannel";
        constructor(public args: any) {}
      },
      EditAdmin: class {
        className = "channels.EditAdmin";
        constructor(public args: any) {}
      },
    },
    contacts: {
      ResolveUsername: class {
        className = "contacts.ResolveUsername";
        constructor(public args: any) {}
      },
    },
    messages: {
      ExportChatInvite: class {
        className = "messages.ExportChatInvite";
        constructor(public args: any) {}
      },
    },
    InputChannel: class {
      className = "InputChannel";
      constructor(public args: any) {}
    },
    InputUser: class {
      className = "InputUser";
      constructor(public args: any) {}
    },
    ChatAdminRights: class {
      className = "ChatAdminRights";
      constructor(public args: any) {}
    },
  };

  const StringSession = class {
    constructor(public value: string) {}
    save() {
      return this.value;
    }
  };

  const password = {
    computeCheck: vi.fn(async () => ({ srpId: 1n })),
  };

  return { FakeTelegramClient, Api, StringSession, password, invokeCalls };
});

vi.mock("telegram", () => ({
  TelegramClient: mocks.FakeTelegramClient,
  Api: mocks.Api,
  password: mocks.password,
}));
vi.mock("telegram/sessions", () => ({
  StringSession: mocks.StringSession,
}));

import { env } from "../../src/config";
import {
  isMtprotoConfigured,
  hasMtprotoSession,
  resolveBotUsername,
  mtprotoLogin,
  mtprotoCreateGroup,
  persistEnv,
  disconnectMtproto,
} from "../../src/services/mtproto-bot.service";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// 測試環境變數(vitest.config.ts 未含 TG_*,此處補)
vi.stubEnv("TG_API_ID", "35418343");
vi.stubEnv("TG_API_HASH", "a7515194660dd73f03eaf7c19ab3158e");
vi.stubEnv("TG_SESSION_PHONE", "+886988255488");
vi.stubEnv("VIP_ROOM_MT_PROTO_INTERVAL_MS", "0"); // 測試不節流

const tmpEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), "mtproto-unit-"));
const originalCwd = process.cwd();

describe("mtproto-bot.service 單元測試", () => {
  beforeAll(() => {
    process.chdir(tmpEnvDir);
  });
  afterAll(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmpEnvDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    mocks.FakeTelegramClient._setAuthorized(false);
    mocks.invokeCalls.length = 0;
    vi.unstubAllEnvs();
    vi.stubEnv("TG_API_ID", "35418343");
    vi.stubEnv("TG_API_HASH", "a7515194660dd73f03eaf7c19ab3158e");
    vi.stubEnv("TG_SESSION_PHONE", "+886988255488");
    vi.stubEnv("VIP_ROOM_MT_PROTO_INTERVAL_MS", "0");
    vi.stubEnv("TG_SESSION_STRING", "");
    vi.stubEnv("TG_LOGIN_CODE", "");
    await disconnectMtproto();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("isMtprotoConfigured: TG_* 齊備才 true(.env 已提供 → true)", () => {
    // 測試環境 process.env 由 vi.stubEnv 提供,且 .env(dotenv)也有真實值
    expect(isMtprotoConfigured()).toBe(true);
    vi.stubEnv("TG_API_ID", "");
    vi.stubEnv("TG_API_HASH", "");
    vi.stubEnv("TG_SESSION_PHONE", "");
    expect(isMtprotoConfigured()).toBe(false);
  });

  it("process.env 動態值優先於啟動時 parse(登入後重跑免重啟)", async () => {
    // 即便 .env 沒有 TG_LOGIN_CODE,stub 的 process.env 也應被採用
    vi.stubEnv("TG_LOGIN_CODE", "99999");
    const result = await mtprotoLogin();
    expect(result.ok).toBe(true);
    expect(mocks.invokeCalls.some((c) => c.request.className === "auth.SignIn")).toBe(true);
  });

  it("resolveBotUsername: env 優先,預設 hermes bot", () => {
    expect(resolveBotUsername()).toBe("hermes_zvbm4z6vpz3y2fc6_bot");
    vi.stubEnv("TG_BOT_USERNAME", "@custom_bot");
    expect(resolveBotUsername()).toBe("custom_bot");
  });

  it("mtprotoLogin: 無 code → needsCode(true),不卡住", async () => {
    const result = await mtprotoLogin();
    expect(result.ok).toBe(false);
    expect(result.needsCode).toBe(true);
    expect(result.phoneCodeHash).toBe("FAKE_PHONE_CODE_HASH");
  });

  it("mtprotoLogin: 提供 code → 登入成功,存 session", async () => {
    vi.stubEnv("TG_LOGIN_CODE", "12345");
    const result = await mtprotoLogin();
    expect(result.ok).toBe(true);
    expect(result.sessionString).toBe("FAKE_SESSION_STRING");
    expect(result.userId).toBe("123456789");
    // 有送出 auth.SignIn
    expect(mocks.invokeCalls.some((c) => c.request.className === "auth.SignIn")).toBe(true);
  });

  it("mtprotoLogin: 已授權 → 直接回傳 ok(不重複送 code)", async () => {
    mocks.FakeTelegramClient._setAuthorized(true);
    const result = await mtprotoLogin();
    expect(result.ok).toBe(true);
    expect(mocks.invokeCalls.length).toBe(0);
  });

  it("mtprotoCreateGroup: 完整流程(建群→拉 bot→admin→invite link)", async () => {
    vi.stubEnv("TG_SESSION_STRING", "FAKE_SESSION_STRING");
    vi.stubEnv("TG_LOGIN_CODE", "12345");
    const result = await mtprotoCreateGroup("VIP Test Group");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.group.chatId).toBe("-100987654321");
    expect(result.group.channelId).toBe("987654321");
    expect(result.group.inviteLink).toBe("https://t.me/+FAKEINVITE");

    const classNames = mocks.invokeCalls.map((c) => c.request.className);
    expect(classNames).toContain("channels.CreateChannel");
    expect(classNames).toContain("contacts.ResolveUsername");
    expect(classNames).toContain("channels.InviteToChannel");
    expect(classNames).toContain("channels.EditAdmin");
    expect(classNames).toContain("messages.ExportChatInvite");
  });

  it("mtprotoCreateGroup: 未登入且無 code → needsCode(先走 login 流程)", async () => {
    vi.stubEnv("TG_SESSION_STRING", "");
    vi.stubEnv("TG_LOGIN_CODE", "");
    const result = await mtprotoCreateGroup("No Session");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.needsCode).toBe(true);
    // 有先送 sendCode(phoneCodeHash 存在)
    expect(mocks.invokeCalls.some((c) => c.request.className === "auth.SignIn")).toBe(false);
  });

  it("persistEnv: 新增/覆寫 .env key", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mtproto-env-"));
    const file = path.join(dir, ".env");
    const oldCwd = process.cwd();
    process.chdir(dir);
    try {
      persistEnv("TG_SESSION_STRING", "ABC");
      persistEnv("TG_SESSION_STRING", "DEF");
      persistEnv("TG_LOGIN_CODE", "123");
      const content = fs.readFileSync(file, "utf8");
      expect(content).toContain("TG_SESSION_STRING=DEF");
      expect(content).toContain("TG_LOGIN_CODE=123");
      // 只有一個 TG_SESSION_STRING
      expect(content.split("TG_SESSION_STRING=").length - 1).toBe(1);
    } finally {
      process.chdir(oldCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
