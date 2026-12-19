import type { FastifyInstance, FastifyPluginOptions } from "fastify";
import { stat } from "fs/promises";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { brandAssets } from "../db/schema";
import { Errors } from "../utils/errors";
import { isInsideLogosDir } from "../utils/uploads";

// ─────────────────────────────────────────────────────────────
// 品牌資源公開端點(Track B-1 / B.4)
//   GET /api/v1/brand/active-logo — 回目前啟用中的 logo(公開,不需 auth)
//   回傳 { url, name, width, height, mimeType } + Cache-Control: public, max-age=300
//   無 active logo 或實體檔不存在 → 404(前端 fallback 到 built-in)
// ─────────────────────────────────────────────────────────────
export default async function brandRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  fastify.get("/active-logo", async (_request, reply) => {
    const rows = await db.select().from(brandAssets).where(eq(brandAssets.isActive, true)).limit(1);
    const asset = rows[0];
    if (!asset) {
      throw Errors.notFound("No active brand logo");
    }
    // M5:實體檔必須存在(避免 dangling URL 被當 active 回傳);
    // 且必須位於 logos dir 內(防 DB 被竄改成外部路徑)
    if (!isInsideLogosDir(asset.filePath)) {
      throw Errors.notFound("No active brand logo");
    }
    try {
      await stat(asset.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw Errors.notFound("No active brand logo");
      }
      throw err;
    }
    reply.header("Cache-Control", "public, max-age=300");
    return reply.send({
      url: asset.publicUrl,
      name: asset.name,
      width: asset.width,
      height: asset.height,
      mimeType: asset.mimeType,
    });
  });
}
