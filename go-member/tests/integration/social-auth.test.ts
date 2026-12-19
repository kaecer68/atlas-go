import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import * as path from "path";
import { buildApp } from "../../src/app.ts";
import { buildGrpcServer } from "../../src/grpc/server.ts";
import { db } from "../../src/db/index";
import { users } from "../../src/db/schema";
import { eq, inArray } from "drizzle-orm";
import type { FastifyInstance } from "fastify";

const PROTO_PATH = path.resolve(__dirname, "../../contracts/proto/member.proto");

let app: FastifyInstance;
let grpcServer: grpc.Server | null;
let grpcPort: number;
let client: any;
const createdEmails: string[] = [];
const LINE_USER_ID = "test-line-user-123";

function loadPackage() {
  const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false, longs: String, enums: String, defaults: true, oneofs: true,
  });
  const protoDescriptor = grpc.loadPackageDefinition(packageDefinition) as any;
  return protoDescriptor.api.v1.MemberService;
}

function grpcCall(method: string, request: any): Promise<any> {
  return new Promise((resolve, reject) => {
    client[method](request, (err: any, res: any) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
}

describe("Social Auth LINE binding → gRPC lookup", () => {
  beforeAll(async () => {
    app = await buildApp();

    grpcServer = buildGrpcServer();
    grpcPort = await new Promise<number>((resolve, reject) => {
      grpcServer!.bindAsync("0.0.0.0:0", grpc.ServerCredentials.createInsecure(), (err, port) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
    grpcServer!.start();

    const MemberService = loadPackage();
    client = new MemberService(`127.0.0.1:${grpcPort}`, grpc.credentials.createInsecure()) as any;
  });

  afterAll(async () => {
    grpcServer?.forceShutdown();
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  it("lineAuth: mock LINE code→token→userInfo, binds provider=line + providerId=LINE userId", async () => {
    // Mock global.fetch:LINE token → LINE profile(userId)
    const mockFetch = vi.fn()
      // 第一次: LINE token endpoint
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "fake-line-token" }), { status: 200 }))
      // 第二次: LINE profile endpoint
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ userId: LINE_USER_ID, displayName: "Test Line User", pictureUrl: "" }),
          { status: 200 }
        )
      );
    vi.stubGlobal("fetch", mockFetch);

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/social/line",
      payload: { code: "fake-line-code", redirectUri: "http://localhost/callback" },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.user.provider).toBe("line");
    expect(body.accessToken).toBeTruthy();
    createdEmails.push(`${LINE_USER_ID}@line.user`);

    // DB 綁定檢查:provider=line, providerId=LINE userId
    const user = await db.select().from(users).where(eq(users.email, `${LINE_USER_ID}@line.user`)).limit(1);
    expect(user[0]).toBeDefined();
    expect(user[0].provider).toBe("line");
    expect(user[0].providerId).toBe(LINE_USER_ID);
    expect(user[0].emailVerified).toBe(true);

    vi.unstubAllGlobals();
  });

  it("banned user 不能經 social login 重新取得 token(審計 S1-1)", async () => {
    const bannedLineId = "banned-line-user-999";
    const bannedEmail = `${bannedLineId}@line.user`;
    const passwordHash = await (await import("../../src/utils/crypto")).hashPassword("TestPass123!");
    const [user] = await db
      .insert(users)
      .values({
        email: bannedEmail,
        passwordHash,
        name: "Banned Line",
        status: "approved",
        emailVerified: true,
        provider: "line",
        providerId: bannedLineId,
        banned: true,
        bannedAt: new Date(),
        loginAttempts: 0,
      })
      .returning();
    createdEmails.push(bannedEmail);

    // Mock LINE code→token→userInfo
    const mockFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "fake-line-token" }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ userId: bannedLineId, displayName: "Banned Line", pictureUrl: "" }),
          { status: 200 }
        )
      );
    vi.stubGlobal("fetch", mockFetch);

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/social/line",
      payload: { code: "fake-line-code", redirectUri: "http://localhost/callback" },
    });

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error.code).toBe("FORBIDDEN");
    vi.unstubAllGlobals();
  });

  it("GetMembershipByPlatform(line, LINE userId) → resolves bound member (not anonymous)", async () => {
    // 沿用上一個 test 綁定的 user(provider=line, providerId=LINE_USER_ID)
    const resp = await grpcCall("GetMembershipByPlatform", {
      platform: "line",
      platformUserId: LINE_USER_ID,
    });
    expect(resp.isAnonymous).toBe(false);
    expect(resp.userId).toBeTruthy();
    expect(resp.tier).toBe("TIER_FREE"); // 預設 free(未設定付費 tier)
    expect(resp.permissions).toContain("chat.group.read");
  });

  it("GetMembershipByPlatform(line, unbound id) → anonymous free", async () => {
    const resp = await grpcCall("GetMembershipByPlatform", {
      platform: "line",
      platformUserId: "unbound-line-999",
    });
    expect(resp.isAnonymous).toBe(true);
    expect(resp.tier).toBe("TIER_FREE");
    expect(resp.permissions).toEqual(["chat.group.read"]);
  });
});
