import { buildApp } from "./app";
import { startGrpcServer } from "./grpc";
import { startExpiryCron } from "./expiry-cron";
import { env } from "./config";

async function start() {
  try {
    const app = await buildApp();
    const port = env.PORT;

    await app.listen({ port, host: "0.0.0.0" });
    app.log.info(`REST server running on port ${port}`);

    // 啟動到期降級排程(每日檢查)
    startExpiryCron();

    const grpcServer = await startGrpcServer();
    if (grpcServer) {
      app.log.info(`gRPC server started on port ${env.GRPC_PORT}`);
    } else {
      app.log.warn("gRPC server skipped (proto unavailable) - REST API fully functional");
    }
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}

start();