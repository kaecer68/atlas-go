import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { authenticate } from "../middleware/authenticate";
import { requireAdmin } from "../middleware/admin";
import { env } from "../config";
import { zodValidationError } from "../utils/errors";
import { auditService, auditActor } from "../services/audit.service";

// ─────────────────────────────────────────────────────────────
// atlas 資料通道 API key 管理(issue #1776 Phase 2)
//
//   GET /api/v1/admin/atlas/channel-keys             → 列出(遮罩,admin auth)
//   PUT /api/v1/admin/atlas/channel-keys/:provider   → 更新(admin auth + 審計)
//
// 這是 member→atlas 的第一條 service-to-service 代理:瀏覽器只帶會員
// session,atlas 的 ATLAS_API_KEY / ATLAS_ADMIN_KEY 都留在 server 端 env,
// 絕不下發。key 明文不進審計日誌(連遮罩都不記,寧缺勿混)。
//
// atlas 側契約(PR #1871):
//   GET  /api/admin/channel-keys        → { keys: [...], encryption_enabled }
//   PUT  /api/admin/channel-keys/:prov  body {api_key, updated_by}
//   認證: Authorization: Bearer <ATLAS_API_KEY> + X-Admin-Key: <ATLAS_ADMIN_KEY>
// ─────────────────────────────────────────────────────────────

const updateKeySchema = z.object({
  api_key: z.string().min(8, "api_key 至少 8 字元").max(512),
});

/** server-to-server 呼叫 atlas;回傳 status + body(失敗不拋,交由呼叫端映射) */
async function atlasFetch(
  method: "GET" | "PUT",
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  const k = atlasKeys();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${k.apiKey}`,
    "X-Admin-Key": k.adminKey,
  };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${k.base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    // 代理逾時:面板互動不該等超過 10s(atlas 正常 <1s)
    signal: AbortSignal.timeout(10_000),
  });
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = { error: `atlas returned non-JSON response (${res.status})` };
  }
  return { status: res.status, json };
}

// 讀 process.env 而非 env 快照:測試可動態切換(同 internal-auth.ts 先例);
// dotenv 已於 config() 載入。
function atlasKeys(): { base: string; apiKey: string; adminKey: string } {
  return {
    base: env.ATLAS_API_BASE,
    apiKey: process.env.ATLAS_API_KEY ?? "",
    adminKey: process.env.ATLAS_ADMIN_KEY ?? "",
  };
}

function requireAtlasKeys(): boolean {
  const k = atlasKeys();
  return Boolean(k.apiKey && k.adminKey);
}

/** 取出 requireAdmin 之後的請求者身分(審計用) */
function actorEmail(request: FastifyRequest): string {
  const email = (request as unknown as { user?: { email?: string } }).user?.email;
  return email ?? "admin";
}

export async function adminChannelsRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("preHandler", authenticate);
  app.addHook("preHandler", requireAdmin);

  app.get("/atlas/channel-keys", async (_request, reply) => {
    if (!requireAtlasKeys()) {
      return reply.status(503).send({
        error: { code: "ATLAS_KEYS_NOT_CONFIGURED", message: "ATLAS_API_KEY / ATLAS_ADMIN_KEY 未設定" },
      });
    }
    const { status, json } = await atlasFetch("GET", "/api/admin/channel-keys");
    return reply.status(status).send(json);
  });

  app.put("/atlas/channel-keys/:provider", async (request, reply) => {
    if (!requireAtlasKeys()) {
      return reply.status(503).send({
        error: { code: "ATLAS_KEYS_NOT_CONFIGURED", message: "ATLAS_API_KEY / ATLAS_ADMIN_KEY 未設定" },
      });
    }
    const provider = String((request.params as { provider?: string }).provider ?? "");
    const parsed = updateKeySchema.safeParse(request.body);
    if (!parsed.success) {
      return zodValidationError(parsed.error);
    }

    const { status, json } = await atlasFetch("PUT", `/api/admin/channel-keys/${encodeURIComponent(provider)}`, {
      api_key: parsed.data.api_key,
      updated_by: actorEmail(request),
    });

    // 審計:成敗都記(誰在何時對哪個 provider 做了更新嘗試)。
    // 刻意不記 key 本身(明文/遮罩都不記)。
    await auditService.log({
      ...auditActor(request),
      action: "atlas.channel_key.update",
      targetType: "atlas_channel_key",
      targetId: provider,
      afterData: { atlas_status: status },
    });

    return reply.status(status).send(json);
  });
}
