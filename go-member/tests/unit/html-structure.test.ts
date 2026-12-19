import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { readdirSync } from "fs";
import { Script } from "node:vm";
import { resolve, join } from "path";

// 檢查所有 public HTML 的 <script>/</script> 配對, 防止 M3 類 regression
const PUBLIC_HTML = [
  "login.html",
  "dashboard.html",
  "apply.html",
  "apply-success.html",
  "checkout.html",
  "forgot-password.html",
];

describe("public HTML 結構 (script 配對)", () => {
  for (const file of PUBLIC_HTML) {
    it(`${file}: <script> 與 </script> 數量配對`, () => {
      const html = readFileSync(resolve(__dirname, "../../src/public", file), "utf-8");
      const opens = (html.match(/<script\b/g) || []).length;
      const closes = (html.match(/<\/script>/g) || []).length;
      expect(opens).toBe(closes);
      expect(opens).toBeGreaterThan(0);
    });

    it(`${file}: brandLogo img 存在 + img.src 有同源 regex`, () => {
      const html = readFileSync(resolve(__dirname, "../../src/public", file), "utf-8");
      expect(html).toContain("brandLogo");
      // M4: img.src 同源驗證 regex
      expect(html).toContain("public\\/uploads\\/logos");
    });
  }

  it("dashboard: 有 nav 與 brand logo img (top bar 需求)", () => {
    const html = readFileSync(resolve(__dirname, "../../src/public/dashboard.html"), "utf-8");
    expect(html).toContain("brandLogo");
    expect(html).toContain("nav-logo");
  });
});

describe("admin HTML 安全結構 (審計 PR-4)", () => {
  it("admin: 登入表單不得包含硬編碼帳號/密碼", () => {
    const html = readFileSync(resolve(__dirname, "../../src/admin/index.html"), "utf-8");
    expect(html).not.toContain('value="admin@goluck.local"');
    expect(html).not.toContain('value="AdminPass!2026"');
    expect(html).not.toContain("AdminPass");
  });

  it("admin: 用戶/角色/等級/宗教/OAuth 表格模板使用 escapeHtml", () => {
    const html = readFileSync(resolve(__dirname, "../../src/admin/index.html"), "utf-8");
    // users 表(email/displayName)、roles 表、tiers 表、religions 表、oauth clients 表
    expect(html).toContain("escapeHtml(user.email)");
    expect(html).toContain("escapeHtml(user.displayName");
    expect(html).toContain("escapeHtml(role.displayName)");
    expect(html).toContain("escapeHtml(tier.name)");
    expect(html).toContain("escapeHtml(religion.displayName)");
    expect(html).toContain("escapeHtml(client.name)");
    expect(html).toContain("escapeHtml(uri)");
    // 審查複審補強:sessions 表 UA / viewUser modal 詳細欄位 / bindings platformUserId
    expect(html).toContain("escapeHtml(session.userAgent");
    expect(html).toContain("escapeHtml(user.name");
    expect(html).toContain("escapeHtml(user.nickname");
    expect(html).toContain("escapeHtml(user.phone");
    expect(html).toContain("escapeHtml(b.platformUserId)");
  });
});

// ─── 2026-09-09 事故 regression(PR #40「忘記密碼獨立頁」)──────────────────
// 事故:login.html 的忘記密碼 HTML 片段被誤插入 <script> 區塊內 → 整個 inline
// script SyntaxError → 沒有註冊 submit handler → 瀏覽器改走原生表單送出
// POST /login(該路由不存在)→ 使用者看到 404「Route POST:/login not found」,
// 而且「記住我的 email」預填也一起失效(帶入瀏覽器舊的錯誤預設帳密)。
// 這個測試用 JS parser(script mode,非 function body)檢查每個 inline script 的
// 語法,防止同類事故再發生。
describe("public/admin HTML inline script 語法 (2026-09-09 login 404 事故 regression)", () => {
  const HTML_DIRS = [
    resolve(__dirname, "../../src/public"),
    resolve(__dirname, "../../src/admin"),
  ];
  const files: string[] = [];
  for (const dir of HTML_DIRS) {
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".html")) files.push(join(dir, name));
    }
  }

  function inlineScripts(html: string): string[] {
    return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  }

  it("至少掃到多個頁面的 inline script(掃描目標沒失效)", () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
    const total = files.reduce((n, f) => n + inlineScripts(readFileSync(f, "utf-8")).length, 0);
    expect(total).toBeGreaterThan(0);
  });

  for (const file of files) {
    const rel = file.replace(resolve(__dirname, "../..") + "/", "");
    it(`${rel}: 每個 inline script 可被 JS parser 解析(不得有 HTML 誤插入)`, () => {
      const html = readFileSync(file, "utf-8");
      inlineScripts(html).forEach((js, idx) => {
        // vm.Script 以「script」模式 parse:瀏覽器碰到 top-level return 等情況會
        // SyntaxError,而 new Function() 會誤判為合法 → 必須用 vm.Script。
        const parse = () => new Script(js);
        expect(parse, `${rel} inline script #${idx} 語法錯誤`).not.toThrow();
      });
    });
  }

  it("login.html: 有註冊 submit handler 並設 js-ready 旗標", () => {
    const html = readFileSync(resolve(__dirname, "../../src/public/login.html"), "utf-8");
    expect(html).toContain('form.dataset.jsReady = "1";');
    expect(html).toContain('form.addEventListener("submit"');
    // 登入表單必須送 API 路徑,不是頁面路徑(404 事故的直接表徵)
    expect(html).toContain('fetch("/api/v1/auth/login"');
  });

  it("login.html: 有原生送出的安全網(script 失效時不會出現 404 白屏)", () => {
    const html = readFileSync(resolve(__dirname, "../../src/public/login.html"), "utf-8");
    // 斷言「行為」而非註解文字(審查 M-2a):listener 被刪掉、註解留著 → 這裡要 FAIL
    expect(html).toContain('document.addEventListener("submit"');
    expect(html).toContain('loginForm.dataset.jsReady === "1"');
    expect(html).toContain("e.preventDefault();");
    // 安全網必須排在主腳本之前,才可能在主腳本失效時生效
    expect(html.indexOf('document.addEventListener("submit"')).toBeLessThan(
      html.indexOf('const form = document.getElementById("loginForm")')
    );
  });

  it("login.html: 記住帳密機制(email + 密碼 + opt-in + opt-out)存在", () => {
    const html = readFileSync(resolve(__dirname, "../../src/public/login.html"), "utf-8");
    expect(html).toContain('"go_member_remember_email"');
    expect(html).toContain('"go_member_remember_pw"');
    expect(html).toContain('"go_member_remember_pref"');
    expect(html).toContain("applyRememberedCredentials");
    // 密碼只存此瀏覽器,且需明示共用電腦風險
    expect(html).toContain("共用電腦請取消勾選");
    // 2026-09-11 使用者回饋:預設要記住(opt-out),但必須尊重手動切換
    expect(html).toContain("if (box && !box.dataset.userToggled) box.checked = true;");
    expect(html).toContain("box.dataset.userToggled");
    // pref key 升版:舊 key 的 "off" 是 opt-in 時代的隱含值,不能當成使用者選擇
    expect(html).toContain('"go_member_remember_pref_v2"');
    expect(html).toContain("LEGACY_PREF_KEY");
    // 審查 H-1:使用者取消勾選後不得被還原(touched 旗標要真的被讀)
    expect(html).toContain("!box.dataset.userToggled");
    // 登入成功一律更新瀏覽器密碼管理員(修掉舊的錯誤預設帳密)
    expect(html).toContain("navigator.credentials.store(");
  });

  it("server: POST /login 不再回 Fastify 預設 JSON 404(原生送出保護)", () => {
    const app = readFileSync(resolve(__dirname, "../../src/app.ts"), "utf-8");
    expect(app).toContain('app.post("/login"');
    expect(app).toContain("js_required");
  });

  it("server: /public/*.html 一律 301 導回注入 nonce 的乾淨路由(審查 M-1)", () => {
    const app = readFileSync(resolve(__dirname, "../../src/app.ts"), "utf-8");
    expect(app).toContain("PUBLIC_HTML_CLEAN_URLS");
    // hook 必須在 static 之前註冊,否則 static 路由繼承不到這個 hook
    expect(app.indexOf("PUBLIC_HTML_CLEAN_URLS")).toBeLessThan(
      app.indexOf("await app.register(fastifyStatic")
    );
    // 每個對外頁面都要有乾淨 URL 對應
    for (const page of [
      "login",
      "apply",
      "apply-success",
      "dashboard",
      "checkout",
      "forgot-password",
      "reset-password",
    ]) {
      const html = readFileSync(resolve(__dirname, `../../src/public/${page}.html`), "utf-8");
      expect(html.length).toBeGreaterThan(0);
      expect(app).toContain(`: "/${page}",`);
    }
  });
});
