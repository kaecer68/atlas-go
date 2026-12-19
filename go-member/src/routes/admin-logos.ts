import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { mkdir, stat, unlink, writeFile } from "fs/promises";
import path from "path";
import { eq, desc, sql } from "drizzle-orm";
import { db } from "../db";
import { brandAssets, users } from "../db/schema";
import { authenticate } from "../middleware/authenticate";
import { requireAdmin } from "../middleware/admin";
import { AppError, Errors } from "../utils/errors";
import { isInsideLogosDir, resolveLogoUploadDir, PUBLIC_LOGO_URL_PREFIX } from "../utils/uploads";
import multipart from "@fastify/multipart";

// ─────────────────────────────────────────────────────────────
// 品牌資源管理(Logo CRUD)— Track B.3
//   GET    /api/v1/admin/logos              → 列出所有(admin auth)
//   POST   /api/v1/admin/logos              → multipart 上傳(admin auth)
//   DELETE /api/v1/admin/logos/:id          → 軟刪除(isActive=false)+ unlink 實體檔
//   POST   /api/v1/admin/logos/:id/activate → 設為 active(其他 deactivate)
//
// 限制: png / jpg, size <= 2MB, 檔名不得含 ../ (path traversal)
// 檔案寫入 uploads/logos/<timestamp>-<slug>.<ext>
// ─────────────────────────────────────────────────────────────
const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2MB
// busboy backstop:比 2MB 多一點,讓 handler 的手動檢查先觸發(回標準 AppError 413)
const BUSBOY_FILE_SIZE_LIMIT = MAX_FILE_SIZE + 64 * 1024;
const ALLOWED_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
};

// H4:brand active slot 序列化鎖(advisory xact lock;tx 內第一條 statement 取鎖,
// 保證 POST /logos(isActive) 與 /activate 的 deactivate→activate 原子化)
const BRAND_ACTIVE_LOCK = { classid: 6001, objid: 1 };

// drizzle transaction 型別(PgTransaction)
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function ensureUploadsDir(): Promise<void> {
  await mkdir(resolveLogoUploadDir(), { recursive: true });
}

/** slug 正規化:小寫 + 字母數字 + dash,最多 64 字元 */
function sanitizeSlug(input: string): string {
  const cleaned = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "logo";
}

/** 從原始檔名取 slug(去副檔名) */
function slugFromFilename(filename: string): string {
  const base = path.basename(filename, path.extname(filename));
  return sanitizeSlug(base);
}

/** 把所有 active 的 logo 設為 inactive(partial unique index 只允許一筆 active) */
async function deactivateAllActive(tx: Tx): Promise<void> {
  await tx
    .update(brandAssets)
    .set({ isActive: false, updatedAt: new Date() })
    .where(eq(brandAssets.isActive, true));
}

/** H4:取得 brand active slot advisory lock(必須是 tx 第一條 statement) */
async function lockActiveSlot(tx: Tx): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(${BRAND_ACTIVE_LOCK.classid}, ${BRAND_ACTIVE_LOCK.objid})`
  );
}

/**
 * M1:magic bytes 偵測真實圖片型別(不信任 client MIME)
 * PNG signature: 89 50 4E 47 0D 0A 1A 0A;JPEG: FF D8 FF
 */
function detectMime(buffer: Buffer): "png" | "jpg" | null {
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return "png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "jpg";
  }
  return null;
}

export default async function adminLogosRoutes(
  fastify: FastifyInstance,
  _opts: FastifyPluginOptions
) {
  // admin auth(與 routes/admin.ts 相同:JWT verify + role=admin 檢查)
  fastify.addHook("preHandler", authenticate);
  fastify.addHook("preHandler", requireAdmin);

  // multipart 解析;size 超限由 handler 手動檢查回 413(backstop 也映射成 AppError 413)
  // H3:preservePath=false(busboy 會 basename filename,.. 變空字串);handler 的
  // .. / / / \ 檢查仍保留當 defense-in-depth
  await fastify.register(multipart, {
    limits: { files: 1, fields: 10, fileSize: BUSBOY_FILE_SIZE_LIMIT },
    throwFileSizeLimit: true,
    preservePath: false,
  });

  /** GET /api/v1/admin/logos — 列出所有 logo(含上傳者 email) */
  fastify.get("/logos", async () => {
    const rows = await db
      .select({
        id: brandAssets.id,
        name: brandAssets.name,
        slug: brandAssets.slug,
        filePath: brandAssets.filePath,
        publicUrl: brandAssets.publicUrl,
        mimeType: brandAssets.mimeType,
        sizeBytes: brandAssets.sizeBytes,
        width: brandAssets.width,
        height: brandAssets.height,
        isActive: brandAssets.isActive,
        uploadedBy: brandAssets.uploadedBy,
        uploadedByEmail: users.email,
        createdAt: brandAssets.createdAt,
        updatedAt: brandAssets.updatedAt,
      })
      .from(brandAssets)
      // uploadedBy 目前是 text(非 FK),用 uuid::text 對齊 join 拿 email
      .leftJoin(users, sql`${users.id}::text = ${brandAssets.uploadedBy}`)
      .orderBy(desc(brandAssets.createdAt));
    return { logos: rows };
  });

  /**
   * POST /api/v1/admin/logos — multipart 上傳
   * 欄位契約: name? / slug? / isActive? MUST 在 file 之前送出(後端先用
   * request.file() 取檔,filePart.fields 只包含 file 之前已解析的欄位;
   * file 之後的欄位不會出現在 fields 中)
   * 限制: png / jpg, <= 2MB, 檔名不得含 ../ (path traversal)
   */
  fastify.post("/logos", async (request) => {
    await ensureUploadsDir();

    const filePart = await request.file();
    if (!filePart) {
      throw Errors.validation("缺少檔案欄位(file)", "file");
    }

    // 1) path traversal 防護:檔名不得含 .. / 路徑分隔符
    // (H3:preservePath=false 後 busboy 已 basename,這裡是 defense-in-depth)
    const originalName = filePart.filename || "";
    if (
      originalName.includes("..") ||
      originalName.includes("/") ||
      originalName.includes("\\")
    ) {
      filePart.file.resume();
      throw Errors.validation("檔案名稱不合法(不得包含路徑)", "file");
    }

    // 2) 型別白名單:png / jpg
    const mime = (filePart.mimetype || "").toLowerCase();
    const ext = ALLOWED_MIME[mime];
    if (!ext) {
      filePart.file.resume();
      throw Errors.validation("僅支援 png / jpg 圖片", "file");
    }

    // 3) size 限制:2MB(逐 chunk 檢查,超限即斷流回 413)
    // ⚠ 順序:M1 magic bytes 偵測必須在 size check 之後(big.png 才不會被誤判 400)
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of filePart.file) {
        size += chunk.length;
        if (size > MAX_FILE_SIZE) {
          filePart.file.destroy();
          throw new AppError(413, "FILE_TOO_LARGE", "檔案大小不得超過 2MB", "file");
        }
        chunks.push(chunk);
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      // busboy fileSize backstop → 統一映射成 AppError 413
      if ((err as { statusCode?: number }).statusCode === 413) {
        throw new AppError(413, "FILE_TOO_LARGE", "檔案大小不得超過 2MB", "file");
      }
      throw err;
    }
    const buffer = Buffer.concat(chunks);
    if (buffer.length === 0) {
      throw Errors.validation("檔案內容為空", "file");
    }

    // 4) M1:magic bytes 偵測(不信任 client MIME;內容與宣告型別必須一致)
    const detected = detectMime(buffer);
    if (!detected || detected !== ext) {
      throw Errors.validation("檔案內容與宣告型別不符", "file");
    }

    // 5) 欄位(name/slug/isActive;需在 file 之前送出)
    const getField = (name: string): string => {
      const f = filePart.fields[name];
      if (Array.isArray(f)) return String((f[0] as { value?: unknown } | undefined)?.value ?? "");
      return String((f as { value?: unknown } | undefined)?.value ?? "");
    };
    const slug = sanitizeSlug(getField("slug") || slugFromFilename(originalName));
    const name = getField("name").trim() || originalName;
    const isActive = getField("isActive") === "true";

    // 6) 寫檔:uploads/logos/<timestamp>-<slug>.<ext>
    const timestamp = Date.now();
    const storedFilename = `${timestamp}-${slug}.${ext}`;
    const filePath = path.join(resolveLogoUploadDir(), storedFilename);
    const publicUrl = `${PUBLIC_LOGO_URL_PREFIX}/${storedFilename}`;

    await writeFile(filePath, buffer);

    // 7) DB insert
    // claim trace:authenticate → userService.verifyAccessToken 回傳 { userId, email }
    // (JWT sub → DB user lookup → 回 userId),故 request.user.userId 即上傳者 id
    const uploadedBy = (request as { user?: { userId?: string } }).user?.userId ?? null;

    const [inserted] = await db.transaction(async (tx) => {
      if (isActive) {
        // 一次只允許一筆 active(partial unique index):先全 deactivate 再 insert
        // H4:advisory lock 必須是 tx 第一條 statement(序列化並發 activate)
        await lockActiveSlot(tx);
        await deactivateAllActive(tx);
      }
      return tx
        .insert(brandAssets)
        .values({
          slug,
          name,
          filePath,
          publicUrl,
          mimeType: mime,
          sizeBytes: buffer.length,
          width: null,
          height: null,
          isActive,
          uploadedBy,
        })
        .returning();
    });

    return { logo: inserted, message: isActive ? "上傳成功並已啟用" : "上傳成功" };
  });

  /** DELETE /api/v1/admin/logos/:id — 軟刪除(isActive=false)+ unlink 實體檔 */
  fastify.delete("/logos/:id", async (request) => {
    const { id } = request.params as { id: string };
    const existing = await db
      .select({ id: brandAssets.id, filePath: brandAssets.filePath })
      .from(brandAssets)
      .where(eq(brandAssets.id, id))
      .limit(1);
    if (!existing[0]) {
      throw Errors.notFound("找不到此 Logo");
    }
    await db
      .update(brandAssets)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(brandAssets.id, id));
    // H5:軟刪除後連實體檔一起移除(僅限 logos dir 內;外部路徑不碰,
    // 避免 unlink 到 uploads 以外的檔案)
    const filePath = existing[0].filePath;
    if (isInsideLogosDir(filePath)) {
      try {
        await unlink(filePath);
      } catch (err) {
        // ENOENT = 檔已不存在(重跑/手動清過),不視為錯誤
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    return { message: "Logo 已刪除(停用)" };
  });

  /** POST /api/v1/admin/logos/:id/activate — 設為 active(其他 deactivate) */
  fastify.post("/logos/:id/activate", async (request) => {
    const { id } = request.params as { id: string };
    const existing = await db
      .select({ id: brandAssets.id, filePath: brandAssets.filePath })
      .from(brandAssets)
      .where(eq(brandAssets.id, id))
      .limit(1);
    if (!existing[0]) {
      throw Errors.notFound("找不到此 Logo");
    }
    // H5:實體檔不存在 → 不可 re-activate(避免 dangling URL 重新啟用)
    try {
      await stat(existing[0].filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw Errors.validation("Logo 檔案已不存在,無法啟用", "file");
      }
      throw err;
    }
    await db.transaction(async (tx) => {
      // H4:advisory lock 必須是 tx 第一條 statement(序列化並發 activate)
      await lockActiveSlot(tx);
      await deactivateAllActive(tx);
      await tx
        .update(brandAssets)
        .set({ isActive: true, updatedAt: new Date() })
        .where(eq(brandAssets.id, id));
    });
    return { message: "Logo 已啟用" };
  });
}
