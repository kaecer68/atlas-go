import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import * as fs from "fs";
import * as path from "path";
import { env } from "../config";
import { memberGrpcHandlers } from "./handlers";

// Proto 解析路徑策略:
//  1. contracts/proto/member.proto (透過 symlink 從 destiny-cloud 拉入,正式契約來源)
//  2. src/grpc/proto/member.proto (本機 fallback,當 symlink 缺失/未 sync 時使用)
//  3. 都不存在 → 跳過 gRPC 啟動 + warning,REST server 仍可正常運作
const PROTO_CANDIDATES = [
  path.resolve(__dirname, "../../contracts/proto/member.proto"),  // monorepo symlink
  path.resolve(__dirname, "./proto/member.proto"),                // 本地 fallback (tsc 後變 dist/grpc/proto/member.proto)
];

function resolveProtoPath(): string | null {
  for (const p of PROTO_CANDIDATES) {
    if (fs.existsSync(p)) {
      return p;
    }
  }
  return null;
}

function getGrpcCredentials(): grpc.ServerCredentials {
  const tlsCertPath = env.GRPC_TLS_CERT;
  const tlsKeyPath = env.GRPC_TLS_KEY;

  // 生產環境：使用 TLS 加密
  if (tlsCertPath && tlsKeyPath) {
    if (fs.existsSync(tlsCertPath) && fs.existsSync(tlsKeyPath)) {
      const cert = fs.readFileSync(tlsCertPath);
      const key = fs.readFileSync(tlsKeyPath);
      console.log("gRPC: Using TLS encryption");
      return grpc.ServerCredentials.createSsl(null, [
        { private_key: key, cert_chain: cert },
      ]);
    }
    console.warn("gRPC TLS cert/key files not found, falling back to insecure");
  }

  // 開發環境：使用不安全連接（但明確標記）
  if (env.NODE_ENV === "production") {
    // 部署驗證發現(2026-08-25):iMac 內網部署 + hermes-authz 用 insecure_channel,
    // 無 TLS 環境。GRPC_ALLOW_INSECURE=true 允許 production 跑 insecure gRPC —
    // 安全層由內部端點認證(PR-18 的 metadata x-internal-key)提供;
    // 僅限內網/Tailscale,禁止對公網暴露。
    if (env.GRPC_ALLOW_INSECURE === "true") {
      console.warn(
        "gRPC: GRPC_ALLOW_INSECURE=true — 內網 insecure 模式(僅限內網,需配 INTERNAL_API_KEY)"
      );
      return grpc.ServerCredentials.createInsecure();
    }
    console.error("gRPC: Production mode requires TLS certificates!");
    throw new Error("GRPC_TLS_CERT and GRPC_TLS_KEY must be set in production");
  }
  console.warn("gRPC: Using insecure connection (development mode only)");
  return grpc.ServerCredentials.createInsecure();
}

// 常數時間字串比較(防 timing attack)
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function buildGrpcServer(): grpc.Server | null {
  const protoPath = resolveProtoPath();
  if (!protoPath) {
    const candidatesList = PROTO_CANDIDATES.map((p) => `  - ${p}`).join("\n");
    console.warn(
      `[gRPC] No member.proto found at:\n${candidatesList}\n` +
        "[gRPC] Skipping gRPC server. REST server will start normally."
    );
    return null;
  }

  const packageDefinition = protoLoader.loadSync(protoPath, {
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });

  const protoDescriptor = grpc.loadPackageDefinition(packageDefinition) as any;
  const apiV1 = protoDescriptor.api.v1 as any;

  const server = new grpc.Server();

  // 審計 PR-5:gRPC 一律要求 metadata x-internal-key(與 REST 內部端點同 key)
  // 過渡策略同 requireInternalKey:production 未設 key → 拒絕;非 production 未設 → 放行 + warning
  // 用 handler wrapper(grpc-js 無 addInterceptor)
  const expectedKey = process.env.INTERNAL_API_KEY;
  const wrapWithAuth = (handler: any) => {
    if (!expectedKey) {
      if (process.env.NODE_ENV === "production") {
        console.warn("[grpc] INTERNAL_API_KEY 未設定;production 拒絕所有 RPC");
        return (_call: any, callback: any) =>
          callback({ code: grpc.status.PERMISSION_DENIED, message: "INTERNAL_API_KEY not configured" });
      }
      console.warn("[grpc] INTERNAL_API_KEY 未設定;非 production 暫時放行(請盡快設定)");
      return handler;
    }
    return (call: any, callback: any) => {
      const key = call.metadata.get("x-internal-key")[0];
      // 常數時間比較(與 REST 內部端點同標準)
      if (typeof key !== "string" || !safeEqual(key, expectedKey)) {
        return callback({ code: grpc.status.PERMISSION_DENIED, message: "invalid or missing x-internal-key" });
      }
      return handler(call, callback);
    };
  };

  server.addService(apiV1.MemberService.service, {
    // 權限查詢(hermes-authz 消費介面)— 全部包 wrapWithAuth
    GetMembership: wrapWithAuth(memberGrpcHandlers.GetMembership),
    GetMembershipByPlatform: wrapWithAuth(memberGrpcHandlers.GetMembershipByPlatform),
    CheckPermission: wrapWithAuth(memberGrpcHandlers.CheckPermission),
    // 既有 RPC
    ListReligions: wrapWithAuth(memberGrpcHandlers.ListReligions),
    GetReligion: wrapWithAuth(memberGrpcHandlers.GetReligion),
    CreateReligion: wrapWithAuth(memberGrpcHandlers.CreateReligion),
    UpdateReligion: wrapWithAuth(memberGrpcHandlers.UpdateReligion),
    DeleteReligion: wrapWithAuth(memberGrpcHandlers.DeleteReligion),
    ListMembershipTiers: wrapWithAuth(memberGrpcHandlers.ListMembershipTiers),
    GetMembershipTier: wrapWithAuth(memberGrpcHandlers.GetMembershipTier),
    CreateMembershipTier: wrapWithAuth(memberGrpcHandlers.CreateMembershipTier),
    UpdateMembershipTier: wrapWithAuth(memberGrpcHandlers.UpdateMembershipTier),
    DeleteMembershipTier: wrapWithAuth(memberGrpcHandlers.DeleteMembershipTier),
  });

  return server;
}

export async function startGrpcServer(): Promise<grpc.Server | null> {
  const server = buildGrpcServer();
  if (!server) {
    // proto 缺失,REST 仍可啟動
    return null;
  }

  const credentials = getGrpcCredentials();

  return new Promise((resolve, reject) => {
    server.bindAsync(
      `0.0.0.0:${env.GRPC_PORT}`,
      credentials,
      (error, port) => {
        if (error) {
          reject(error);
          return;
        }
        console.log(`gRPC server running on port ${port}`);
        resolve(server);
      }
    );
  });
}
