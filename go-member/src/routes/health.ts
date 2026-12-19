import type { FastifyInstance, FastifyPluginOptions } from "fastify";

export default async function healthRoutes(fastify: FastifyInstance, _opts: FastifyPluginOptions) {
  fastify.get("/", async () => {
    return {
      status: "ok",
      service: "go-member",
      version: "v1.0.0",
    };
  });
}
