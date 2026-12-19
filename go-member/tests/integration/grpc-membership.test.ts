import { describe, it, expect, beforeAll, afterAll } from "vitest";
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

function loadPackage() {
  const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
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

async function registerUser(email: string): Promise<{ id: string; email: string }> {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/applications",
    payload: { email, password: "TestPass123!", name: "gRPC Test" },
  });
  expect(res.statusCode).toBe(201);
  const body = JSON.parse(res.body);
  createdEmails.push(email);
  return { id: body.id, email: body.email };
}

async function setTier(userId: string, tier: string, expiresAt?: Date) {
  await db.update(users).set({
    membershipTier: tier as any,
    membershipExpiresAt: expiresAt || null,
  }).where(eq(users.id, userId));
}

describe("gRPC Membership Query (tier coverage + LINE binding)", () => {
  beforeAll(async () => {
    app = await buildApp();

    // 啟動 gRPC server 綁隨機 port(避免 50058 衝突)
    grpcServer = buildGrpcServer();
    expect(grpcServer).not.toBeNull();
    grpcPort = await new Promise<number>((resolve, reject) => {
      grpcServer!.bindAsync("0.0.0.0:0", grpc.ServerCredentials.createInsecure(), (err, port) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
    grpcServer!.start();

    const MemberService = loadPackage();
    // grpc-js stub 接受 address + credentials(不用手動建 Channel)
    client = new MemberService(
      `127.0.0.1:${grpcPort}`,
      grpc.credentials.createInsecure()
    ) as any;
  });

  afterAll(async () => {
    grpcServer?.forceShutdown();
    await app.close();
    if (createdEmails.length > 0) {
      await db.delete(users).where(inArray(users.email, createdEmails));
    }
  });

  it("anonymous platform user → free tier, not found in DB", async () => {
    const resp = await grpcCall("GetMembershipByPlatform", {
      platform: "line",
      platformUserId: "unknown-line-999",
    });
    expect(resp.isAnonymous).toBe(true);
    expect(resp.tier).toBe("TIER_FREE");
    expect(resp.userId).toBe("");
    expect(resp.permissions).toContain("chat.group.read");
    expect(resp.permissions).not.toContain("chat.group.ask");
    expect(resp.rateLimitPerMinute).toBe(0);
  });

  it("basic tier → includes chat.group.ask + tool.atlas.query, excludes chat.vip.room", async () => {
    const u = await registerUser(`grpc-basic-${Date.now()}@test.local`);
    await setTier(u.id, "basic");

    const m = await grpcCall("GetMembership", { userId: u.id });
    expect(m.tier).toBe("TIER_BASIC");
    expect(m.status).toBe("STATUS_ACTIVE");
    expect(m.permissions).toContain("chat.group.read");
    expect(m.permissions).toContain("chat.group.ask");
    expect(m.permissions).toContain("tool.atlas.query");
    expect(m.permissions).not.toContain("chat.vip.room");
    expect(m.rateLimitPerMinute).toBe(10);

    // CheckPermission
    const ask = await grpcCall("CheckPermission", { userId: u.id, permission: "chat.group.ask" });
    expect(ask.allowed).toBe(true);
    const vip = await grpcCall("CheckPermission", { userId: u.id, permission: "chat.vip.room" });
    expect(vip.allowed).toBe(false);
  });

  it("pro tier → includes chat.vip.room", async () => {
    const u = await registerUser(`grpc-pro-${Date.now()}@test.local`);
    await setTier(u.id, "pro");

    const m = await grpcCall("GetMembership", { userId: u.id });
    expect(m.tier).toBe("TIER_PRO");
    expect(m.permissions).toContain("chat.vip.room");
    expect(m.permissions).toContain("chat.group.ask");
    expect(m.rateLimitPerMinute).toBe(60);

    const vip = await grpcCall("CheckPermission", { userId: u.id, permission: "chat.vip.room" });
    expect(vip.allowed).toBe(true);
  });

  it("expired pro member → status EXPIRED + downgraded to free permissions", async () => {
    const u = await registerUser(`grpc-expired-${Date.now()}@test.local`);
    await setTier(u.id, "pro", new Date("2020-01-01"));

    const m = await grpcCall("GetMembership", { userId: u.id });
    expect(m.status).toBe("STATUS_EXPIRED");
    expect(m.tier).toBe("TIER_FREE"); // 降為 free
    expect(m.permissions).toContain("chat.group.read");
    expect(m.permissions).not.toContain("chat.group.ask");
    expect(m.permissions).not.toContain("chat.vip.room");
    expect(m.rateLimitPerMinute).toBe(0);

    const vip = await grpcCall("CheckPermission", { userId: u.id, permission: "chat.vip.room" });
    expect(vip.allowed).toBe(false);
  });

  it("LINE-bound user → GetMembershipByPlatform resolves (not anonymous)", async () => {
    // 直接模擬 LINE 綁定:provider=line, providerId=LINE userId
    const lineUserId = `line-test-${Date.now()}`;
    const u = await registerUser(`${lineUserId}@line.user`);
    await db.update(users).set({
      provider: "line" as any,
      providerId: lineUserId,
      membershipTier: "basic" as any,
    }).where(eq(users.id, u.id));

    const resp = await grpcCall("GetMembershipByPlatform", {
      platform: "line",
      platformUserId: lineUserId,
    });
    expect(resp.isAnonymous).toBe(false);
    expect(resp.userId).toBe(u.id);
    expect(resp.tier).toBe("TIER_BASIC");
    expect(resp.platformUserId).toBe(lineUserId);
  });

  it("GetMembership unknown user → NOT_FOUND (grpc code 5)", async () => {
    try {
      await grpcCall("GetMembership", { userId: "00000000-0000-0000-0000-000000000000" });
      expect(true).toBe(false); // 不該成功
    } catch (err: any) {
      expect(err.code).toBe(5);
    }
  });
});
