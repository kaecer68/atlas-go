import { describe, it, expect } from "vitest";
import { sanitizeRedirect } from "../../src/utils/redirect";

describe("sanitizeRedirect(open redirect 白名單)", () => {
  it("同源相對路徑 → 保留(hash 移除,token 才不會掉進 fragment)", () => {
    expect(sanitizeRedirect("/apply")).toBe("/apply");
    expect(sanitizeRedirect("/apply?x=1#h")).toBe("/apply?x=1");
    expect(sanitizeRedirect("/dashboard")).toBe("/dashboard");
  });

  it("atlas 官方網域 → 保留(SSO handoff)", () => {
    expect(sanitizeRedirect("https://atlas.goluck.uk/client/home")).toBe("https://atlas.goluck.uk/client/home");
  });

  it("外部網域 → null", () => {
    expect(sanitizeRedirect("https://evil.com")).toBeNull();
    expect(sanitizeRedirect("https://atlas.goluck.uk.evil.com/x")).toBeNull();
    expect(sanitizeRedirect("https://evil.com/atlas.goluck.uk")).toBeNull();
  });

  it("協定相對 // → null", () => {
    expect(sanitizeRedirect("//evil.com")).toBeNull();
    expect(sanitizeRedirect("//atlas.goluck.uk")).toBeNull();
  });

  it("反斜線/控制字元 → null", () => {
    expect(sanitizeRedirect("/\\evil.com")).toBeNull();
    expect(sanitizeRedirect("/apply\n")).toBeNull();
    expect(sanitizeRedirect("\u0000")).toBeNull();
  });

  it("點段/編碼路徑穿越(審查 Critical 15-1)→ null", () => {
    // WHATWG 正規化:/..//evil.com → //evil.com(協定相對,open redirect)
    expect(sanitizeRedirect("/..//evil.com")).toBeNull();
    expect(sanitizeRedirect("/%2e%2e//evil.com")).toBeNull();
    expect(sanitizeRedirect("/a/../../..//evil.com")).toBeNull();
    expect(sanitizeRedirect("/%2E%2E//evil.com")).toBeNull();
  });

  it("合法路徑含 hash(審查 15-2)→ hash 被移除(token 才不會掉進 fragment)", () => {
    expect(sanitizeRedirect("/dashboard#tab=console")).toBe("/dashboard");
    expect(sanitizeRedirect("/apply?x=1#h")).toBe("/apply?x=1");
  });

  it("空值/undefined → null", () => {
    expect(sanitizeRedirect(undefined)).toBeNull();
    expect(sanitizeRedirect(null)).toBeNull();
    expect(sanitizeRedirect("")).toBeNull();
  });

  it("超長 → null", () => {
    expect(sanitizeRedirect("/" + "a".repeat(3000))).toBeNull();
  });
});
