import type { FastifyReply, FastifyRequest } from "fastify";
import { userService } from "../services/user.service";
import { Errors } from "../utils/errors";

/**
 * Bearer token 驗證 middleware。
 * 統一透過 Errors.unauthorized() 拋出 AppError,
 * 由 app.ts setErrorHandler 統一轉成 { error: { code: "UNAUTHORIZED", message } } 格式。
 */
export async function authenticate(request: FastifyRequest, _reply: FastifyReply) {
  const authHeader = request.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw Errors.unauthorized();
  }

  const token = authHeader.slice(7);
  try {
    const payload = await userService.verifyAccessToken(token);
    (request as any).user = payload;
  } catch {
    throw Errors.unauthorized();
  }
}
