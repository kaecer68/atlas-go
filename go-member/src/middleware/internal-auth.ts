import type { FastifyRequest, FastifyReply } from "fastify";
import { Errors } from "../utils/errors";

/**
 * 內部端點認證(審計 PR-5):internal API 一律要求 X-Internal-Key header。
 *
 * 過渡策略(fail-closed 導向):
 *  - production:未設 INTERNAL_API_KEY → 直接拒絕(防止誤部署裸奔)
 *  - 非 production:未設 INTERNAL_API_KEY → 放行 + console.warn(讓本地開發/測試不中斷,
 *    但 production 必須先設好 key)
 *  - 設定後:header 值必須與 env.INTERNAL_API_KEY 相同(常數時間比較)
 */
export async function requireInternalKey(request: FastifyRequest, _reply: FastifyReply) {
  // 讀 process.env 而非 env 快照:測試可動態切換;dotenv 已於 config() 載入
  const expected = process.env.INTERNAL_API_KEY;
  if (!expected) {
    if (process.env.NODE_ENV === "production") {
      throw Errors.forbidden();
    }
    console.warn("[internal-auth] INTERNAL_API_KEY 未設定;非 production 暫時放行(請盡快設定)");
    return;
  }

  const provided = request.headers["x-internal-key"];
  if (typeof provided !== "string" || !safeEqual(provided, expected)) {
    throw Errors.forbidden();
  }
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
