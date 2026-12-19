// OAuth 回跳 redirect 參數白名單(server 版)— 與前端 src/public/login.html getSafeRedirect() 同規則。
// 用途:阻止 open redirect(攻擊者用 ?redirect=https://evil.com 竊取 access token)。
export function sanitizeRedirect(raw: string | undefined | null): string | null {
  if (!raw || raw.length > 2048) return null;
  // 控制字元 / 反斜線(可被瀏覽器當成 // 協定相對)一律拒絕
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 32 || code === 127 || code === 92 /* backslash */) return null;
  }
  try {
    // 用固定 base 解析:合法相對路徑 → origin 為 base;協定相對(//evil.com)或外部絕對 URL → origin 不符
    const base = "https://member.goluck.uk";
    const u = new URL(raw, base);
    if (u.origin === base && raw.startsWith("/") && !raw.startsWith("//")) {
      const out = u.pathname + u.search;
      // ⚠️ 輸出端二次檢查(審查 Critical 15-1):WHATWG 正規化會把
      // /..//evil.com 與 /%2e%2e//evil.com 變成 //evil.com —
      // Location: //evil.com = 協定相對 → open redirect 繞過。
      // 只回傳 pathname+search(不含 hash):避免後續 ?token= 被拼進 fragment(15-2)。
      if (!out.startsWith("/") || out.startsWith("//")) return null;
      return out;
    }
    // atlas 是唯一信任的外部來源(SSO handoff)
    if (u.origin === "https://atlas.goluck.uk" && raw.startsWith("https://atlas.goluck.uk/")) {
      return raw;
    }
    return null;
  } catch {
    return null;
  }
}
