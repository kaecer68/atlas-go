import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq, like, or } from "drizzle-orm";
import { db } from "../../src/db";
import { users, brandAssets } from "../../src/db/schema";
import { buildApp } from "../../src/app";
import type { FastifyInstance } from "fastify";
import { unlinkSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { tmpdir } from "os";

let app: FastifyInstance;
let adminToken: string;
let adminUserId: string;
let userToken: string;
let testUserId: string;
const createdEmails: string[] = [];
const uploadedFiles: string[] = [];

// 1x1 透明 PNG(最小合法 PNG)
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

const UPLOADS_DIR = resolve(process.cwd(), "uploads", "logos");

async function registerAndLogin(email: string, isAdmin = false): Promise<string> {
  await app.inject({
    method: "POST",
    url: "/api/v1/applications",
    payload: { email, password: "TestPass!2026", name: isAdmin ? "AdminTest" : "UserTest" },
  });
  createdEmails.push(email);
  await db.update(users)
    .set({ status: "approved", emailVerified: true, role: isAdmin ? "admin" : "user" })
    .where(eq(users.email, email));
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { email, password: "TestPass!2026" },
  });
  return JSON.parse(login.body).accessToken;
}

/** 組 multipart/form-data body */
function buildMultipart(
  fields: Record<string, string>,
  file?: { filename: string; contentType: string; content: Buffer }
): { boundary: string; body: Buffer } {
  const boundary = "----vitest-boundary-" + Math.random().toString(36).slice(2);
  const chunks: Buffer[] = [];
  const push = (s: string) => chunks.push(Buffer.from(s, "utf8"));
  for (const [k, v] of Object.entries(fields)) {
    push(`--${boundary}\r\n`);
    push(`Content-Disposition: form-data; name="${k}"\r\n\r\n`);
    push(`${v}\r\n`);
  }
  if (file) {
    push(`--${boundary}\r\n`);
    push(`Content-Disposition: form-data; name="file"; filename="${file.filename}"\r\n`);
    push(`Content-Type: ${file.contentType}\r\n\r\n`);
    chunks.push(file.content);
    push(`\r\n`);
  }
  push(`--${boundary}--\r\n`);
  return { boundary, body: Buffer.concat(chunks) };
}

function uploadLogo(opts: {
  token?: string;
  filename?: string;
  contentType?: string;
  content?: Buffer;
  fields?: Record<string, string>;
}) {
  const { token = adminToken, filename = "test-logo.png", contentType = "image/png", content = TINY_PNG, fields = {} } = opts;
  const mp = buildMultipart(fields, { filename, contentType, content });
  return app.inject({
    method: "POST",
    url: "/api/v1/admin/logos",
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": `multipart/form-data; boundary=${mp.boundary}`,
    },
    payload: mp.body,
  });
}

describe("Admin: 品牌資源管理 (Logo CRUD)", () => {
  beforeAll(async () => {
    // ★ 冪等性:前次中斷可能留下 slug 殘留 → 先清掉已知測試 slug,
    // 避免重跑撞 unique constraint
    await db.delete(brandAssets).where(
      or(
        like(brandAssets.slug, "test-logo-%"),
        like(brandAssets.slug, "atlas-go-%"),
        like(brandAssets.slug, "my-cool-%"),
      )
    );

    app = await buildApp();
    adminToken = await registerAndLogin("admin-logos-test@example.com", true);
    const u = await db.select().from(users).where(eq(users.email, "admin-logos-test@example.com")).limit(1);
    adminUserId = u[0]!.id;
    userToken = await registerAndLogin("user-logos-test@example.com");
    const u2 = await db.select().from(users).where(eq(users.email, "user-logos-test@example.com")).limit(1);
    testUserId = u2[0]!.id;
  });

  afterAll(async () => {
    await app.close();
    // ★ 冪等性:雙保險 — 以 uploadedBy=adminUserId 為主,加上幾個已知 slug 模式
    // 避免測試中斷導致 DB 殘留干擾下次重跑
    const rows = await db
      .select({ id: brandAssets.id })
      .from(brandAssets)
      .where(
        or(
          eq(brandAssets.uploadedBy, adminUserId),
          like(brandAssets.slug, "test-logo-%"),
          like(brandAssets.slug, "atlas-go-%"),
          like(brandAssets.slug, "my-cool-%"),
        )
      );
    for (const r of rows) {
      await db.delete(brandAssets).where(eq(brandAssets.id, r.id));
    }
    // 清掉寫入的檔案
    for (const f of uploadedFiles) {
      const p = resolve(UPLOADS_DIR, f);
      if (existsSync(p)) unlinkSync(p);
    }
    for (const email of createdEmails) {
      const u = await db.select().from(users).where(eq(users.email, email)).limit(1);
      if (u[0]) await db.delete(users).where(eq(users.email, email));
    }
  });

  describe("POST /api/v1/admin/logos (上傳)", () => {
    it("上傳成功 → 200 + DB insert + 檔案寫入磁碟", async () => {
      const res = await uploadLogo({
        filename: "ATLAS-GO-Test.png",
        fields: { name: "ATLAS-GO Test Logo", slug: "test-logo-upload", isActive: "true" },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.logo).toBeDefined();
      expect(body.logo.slug).toBe("test-logo-upload");
      expect(body.logo.isActive).toBe(true);
      expect(body.logo.uploadedBy).toBe(adminUserId);
      expect(body.logo.mimeType).toBe("image/png");
      expect(body.logo.sizeBytes).toBe(TINY_PNG.length);
      expect(body.logo.publicUrl).toMatch(/^\/public\/uploads\/logos\/\d+-test-logo-upload\.png$/);

      // 檔名寫入格式:<timestamp>-<slug>.<ext>
      const storedName = body.logo.publicUrl.split("/").pop() as string;
      uploadedFiles.push(storedName);
      expect(existsSync(resolve(UPLOADS_DIR, storedName))).toBe(true);
      expect(readFileSync(resolve(UPLOADS_DIR, storedName)).equals(TINY_PNG)).toBe(true);
    });

    it("上傳後立即啟用會 deactivate 其他 active logo", async () => {
      // 先上傳一張 active(會 deactivate 前一張)
      const res1 = await uploadLogo({
        filename: "logo-second.png",
        fields: { slug: "test-logo-second", isActive: "true" },
      });
      expect(res1.statusCode).toBe(200);
      const secondId = JSON.parse(res1.body).logo.id as string;
      uploadedFiles.push(JSON.parse(res1.body).logo.publicUrl.split("/").pop() as string);

      const list = await app.inject({
        method: "GET",
        url: "/api/v1/admin/logos",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const logos = JSON.parse(list.body).logos as Array<{ id: string; slug: string; isActive: boolean }>;
      const active = logos.filter((l) => l.isActive);
      expect(active.length).toBe(1);
      expect(active[0].id).toBe(secondId);
    });

    it("未指定 slug 時自動從檔名產生", async () => {
      const res = await uploadLogo({ filename: "My-Cool-Logo.png" });
      expect(res.statusCode).toBe(200);
      const logo = JSON.parse(res.body).logo;
      expect(logo.slug).toBe("my-cool-logo");
      uploadedFiles.push(logo.publicUrl.split("/").pop() as string);
    });

    it("size > 2MB → 413", async () => {
      const big = Buffer.alloc(2 * 1024 * 1024 + 1024, 0x89);
      const res = await uploadLogo({ filename: "big.png", content: big });
      expect(res.statusCode).toBe(413);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe("FILE_TOO_LARGE");
    });

    it("非 png/jpg/svg 型別 → 400", async () => {
      const res = await uploadLogo({ filename: "evil.txt", contentType: "text/plain", content: Buffer.from("hello") });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe("VALIDATION_ERROR");
    });

    it("H2:svg 上傳 → 400(不再允許 SVG,XSS 向量)", async () => {
      const res = await uploadLogo({
        filename: "evil.svg",
        contentType: "image/svg+xml",
        content: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe("VALIDATION_ERROR");
      expect(body.error.message).toContain("png / jpg");
    });

    it("M1:png MIME + 非圖片內容 → 400(magic bytes 不符)", async () => {
      const res = await uploadLogo({ filename: "fake.png", contentType: "image/png", content: Buffer.from("not an image at all") });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe("VALIDATION_ERROR");
      expect(body.error.message).toContain("內容與宣告型別不符");
    });

    it("M1:jpeg MIME + png 內容 → 400(magic mismatch)", async () => {
      const res = await uploadLogo({ filename: "fake.jpg", contentType: "image/jpeg", content: TINY_PNG });
      expect(res.statusCode).toBe(400);
      const body = JSON.parse(res.body);
      expect(body.error.code).toBe("VALIDATION_ERROR");
    });

    it("H3:檔名含 ../ (path traversal) → 200,檔名被 basename(無 ..,寫在 logos dir 內)", async () => {
      const res = await uploadLogo({ filename: "../../etc/passwd.png" });
      expect(res.statusCode).toBe(200);
      const logo = JSON.parse(res.body).logo;
      expect(logo.slug).toBe("passwd");
      expect(logo.publicUrl).not.toContain("..");
      expect(logo.publicUrl).toMatch(/^\/public\/uploads\/logos\/\d+-passwd\.png$/);
      const storedName = logo.publicUrl.split("/").pop() as string;
      // ★ 推入 uploadedFiles 追蹤(afterAll 清檔,防重跑殘留)
      uploadedFiles.push(storedName);
      expect(existsSync(resolve(UPLOADS_DIR, storedName))).toBe(true);
    });

    it("缺少檔案 → 400", async () => {
      const mp = buildMultipart({ name: "no file" });
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/admin/logos",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "content-type": `multipart/form-data; boundary=${mp.boundary}`,
        },
        payload: mp.body,
      });
      expect(res.statusCode).toBe(400);
    });

    it("非 admin → 403", async () => {
      const res = await uploadLogo({ token: userToken });
      expect(res.statusCode).toBe(403);
    });

    it("未登入 → 401", async () => {
      const mp = buildMultipart({}, { filename: "x.png", contentType: "image/png", content: TINY_PNG });
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/admin/logos",
        headers: { "content-type": `multipart/form-data; boundary=${mp.boundary}` },
        payload: mp.body,
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe("GET /api/v1/admin/logos (列表)", () => {
    it("回傳所有 logos + 上傳者 email", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/logos",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body.logos)).toBe(true);
      expect(body.logos.length).toBeGreaterThanOrEqual(3);
      const mine = body.logos.filter((l: any) => l.slug.startsWith("test-logo-"));
      expect(mine.length).toBeGreaterThan(0);
      // uploadedBy 是 admin 的 userId,join 出 email
      expect(mine[0].uploadedBy).toBe(adminUserId);
      expect(mine[0].uploadedByEmail).toBe("admin-logos-test@example.com");
    });

    it("非 admin → 403", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/admin/logos",
        headers: { Authorization: `Bearer ${userToken}` },
      });
      expect(res.statusCode).toBe(403);
    });
  });

  describe("POST /api/v1/admin/logos/:id/activate (啟用切換)", () => {
    it("啟用 A → B 自動停用;再啟用 B → A 自動停用", async () => {
      const resA = await uploadLogo({ filename: "toggle-a.png", fields: { slug: "test-logo-toggle-a" } });
      const resB = await uploadLogo({ filename: "toggle-b.png", fields: { slug: "test-logo-toggle-b" } });
      const idA = JSON.parse(resA.body).logo.id as string;
      const idB = JSON.parse(resB.body).logo.id as string;
      uploadedFiles.push(JSON.parse(resA.body).logo.publicUrl.split("/").pop() as string);
      uploadedFiles.push(JSON.parse(resB.body).logo.publicUrl.split("/").pop() as string);

      // 啟用 A
      let r = await app.inject({
        method: "POST",
        url: `/api/v1/admin/logos/${idA}/activate`,
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(r.statusCode).toBe(200);

      let rows = await db.select().from(brandAssets).where(like(brandAssets.slug, "test-logo-toggle-%"));
      expect(rows.find((x) => x.id === idA)?.isActive).toBe(true);
      expect(rows.find((x) => x.id === idB)?.isActive).toBe(false);

      // 啟用 B → A 停用
      r = await app.inject({
        method: "POST",
        url: `/api/v1/admin/logos/${idB}/activate`,
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(r.statusCode).toBe(200);

      rows = await db.select().from(brandAssets).where(like(brandAssets.slug, "test-logo-toggle-%"));
      expect(rows.find((x) => x.id === idB)?.isActive).toBe(true);
      expect(rows.find((x) => x.id === idA)?.isActive).toBe(false);
    });

    it("H4:並發 activate 兩個 logo → 都 200 + 恰好一筆 active(advisory lock 序列化)", async () => {
      const resA = await uploadLogo({ filename: "conc-a.png", fields: { slug: "test-logo-conc-a" } });
      const resB = await uploadLogo({ filename: "conc-b.png", fields: { slug: "test-logo-conc-b" } });
      const idA = JSON.parse(resA.body).logo.id as string;
      const idB = JSON.parse(resB.body).logo.id as string;
      uploadedFiles.push(JSON.parse(resA.body).logo.publicUrl.split("/").pop() as string);
      uploadedFiles.push(JSON.parse(resB.body).logo.publicUrl.split("/").pop() as string);

      const [rA, rB] = await Promise.all([
        app.inject({
          method: "POST",
          url: `/api/v1/admin/logos/${idA}/activate`,
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
        app.inject({
          method: "POST",
          url: `/api/v1/admin/logos/${idB}/activate`,
          headers: { Authorization: `Bearer ${adminToken}` },
        }),
      ]);
      expect(rA.statusCode).toBe(200);
      expect(rB.statusCode).toBe(200);

      const rows = await db.select().from(brandAssets).where(like(brandAssets.slug, "test-logo-conc-%"));
      const active = rows.filter((x) => x.isActive);
      expect(active.length).toBe(1);
    });

    it("M7:不存在的 id → 404(body.error.code = NOT_FOUND)", async () => {
      const r = await app.inject({
        method: "POST",
        url: "/api/v1/admin/logos/00000000-0000-0000-0000-000000000000/activate",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(r.statusCode).toBe(404);
      expect(JSON.parse(r.body).error.code).toBe("NOT_FOUND");
    });
  });

  describe("DELETE /api/v1/admin/logos/:id (軟刪除)", () => {
    it("H5:刪除 → isActive=false(軟刪除,列保留)+ 實體檔被 unlink", async () => {
      const res = await uploadLogo({ filename: "delete-me.png", fields: { slug: "test-logo-delete-me", isActive: "true" } });
      const logo = JSON.parse(res.body).logo;
      const storedName = logo.publicUrl.split("/").pop() as string;
      uploadedFiles.push(storedName); // afterAll 雙保險(檔可能已被 unlink)
      expect(logo.isActive).toBe(true);
      expect(existsSync(resolve(UPLOADS_DIR, storedName))).toBe(true);

      const del = await app.inject({
        method: "DELETE",
        url: `/api/v1/admin/logos/${logo.id}`,
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(del.statusCode).toBe(200);

      const rows = await db.select().from(brandAssets).where(eq(brandAssets.id, logo.id));
      expect(rows.length).toBe(1); // 列保留
      expect(rows[0].isActive).toBe(false); // 軟刪除
      expect(existsSync(resolve(UPLOADS_DIR, storedName))).toBe(false); // H5:實體檔已刪
    });

    it("H5:filePath 指向外部(非 logos dir)→ DELETE 不 unlink 外部檔", async () => {
      const externalFile = join(tmpdir(), `go-member-ext-${Date.now()}.png`);
      writeFileSync(externalFile, TINY_PNG);
      try {
        const [row] = await db
          .insert(brandAssets)
          .values({
            slug: `test-logo-ext-${Date.now()}`,
            name: "external-path-logo",
            filePath: externalFile,
            publicUrl: "/public/uploads/logos/external.png",
            mimeType: "image/png",
            sizeBytes: TINY_PNG.length,
            isActive: false,
            uploadedBy: adminUserId,
          })
          .returning();
        const del = await app.inject({
          method: "DELETE",
          url: `/api/v1/admin/logos/${row.id}`,
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        expect(del.statusCode).toBe(200);
        expect(existsSync(externalFile)).toBe(true); // 外部檔不被 unlink
      } finally {
        if (existsSync(externalFile)) unlinkSync(externalFile);
      }
    });

    it("M7:不存在的 id → 404(body.error.code = NOT_FOUND)", async () => {
      const del = await app.inject({
        method: "DELETE",
        url: "/api/v1/admin/logos/00000000-0000-0000-0000-000000000000",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(del.statusCode).toBe(404);
      expect(JSON.parse(del.body).error.code).toBe("NOT_FOUND");
    });
  });

  describe("公開端點", () => {
    it("GET /api/v1/brand/active-logo 回傳 active logo URL(不需 auth)", async () => {
      // 確保有一張 active 的 test logo
      const up = await uploadLogo({ filename: "public-check.png", fields: { slug: "test-logo-public-check", isActive: "true" } });
      const upLogo = JSON.parse(up.body).logo;
      uploadedFiles.push(upLogo.publicUrl.split("/").pop() as string);

      const res = await app.inject({ method: "GET", url: "/api/v1/brand/active-logo" });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.url).toBe(upLogo.publicUrl);
      expect(body.name).toBe(upLogo.name);
    });

    it("上傳的檔案可經 /public/uploads/logos/<filename> 靜態取得", async () => {
      const up = await uploadLogo({ filename: "static-serve.png", fields: { slug: "test-logo-static-serve" } });
      const logo = JSON.parse(up.body).logo;
      uploadedFiles.push(logo.publicUrl.split("/").pop() as string);

      const res = await app.inject({ method: "GET", url: logo.publicUrl });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("image/png");
      expect(res.rawPayload.equals(TINY_PNG)).toBe(true);
    });

    it("M5:active logo 實體檔被刪 → active-logo 回 404(不給 dangling URL)", async () => {
      const up = await uploadLogo({ filename: "gone.png", fields: { slug: "test-logo-gone", isActive: "true" } });
      const upLogo = JSON.parse(up.body).logo;
      const storedName = upLogo.publicUrl.split("/").pop() as string;
      uploadedFiles.push(storedName);
      expect(existsSync(resolve(UPLOADS_DIR, storedName))).toBe(true);

      unlinkSync(resolve(UPLOADS_DIR, storedName)); // 模擬實體檔遺失

      const res = await app.inject({ method: "GET", url: "/api/v1/brand/active-logo" });
      expect(res.statusCode).toBe(404);
    });

    it("H1:uploads/ 根目錄(非 logos dir)的檔案不可經 /public/uploads/ 取得 → 404", async () => {
      const secretPath = resolve(process.cwd(), "uploads", "not-a-logo-secret.txt");
      writeFileSync(secretPath, "secret");
      try {
        const res = await app.inject({ method: "GET", url: "/public/uploads/not-a-logo-secret.txt" });
        expect(res.statusCode).toBe(404);
      } finally {
        if (existsSync(secretPath)) unlinkSync(secretPath);
      }
    });
  });
});
