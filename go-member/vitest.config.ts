import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // 同檔案內測試順序執行(避免 banned/session 等測試共享 state 的 race)
    sequence: {
      hooks: "list",
      tests: "list",
    },
    // 檔案間序列執行:vip-room 池測試共用 vip_room_pool 表(beforeEach delete 會互相清),
    // 平行跑會 race;序列化換取確定性(總時長仍可接受)。
    fileParallelism: false,
    env: {
      NODE_ENV: "test",
      ENABLE_DEV_MOCKS: "true", // 測試套件依賴 mock OAuth/mock-complete(見 mock-gate.test.ts)
      PORT: "8093",
      BASE_URL: "http://localhost:8093",
      DATABASE_URL: "postgresql://postgres:postgres@localhost:5432/go_member_test",
      REDIS_URL: "redis://localhost:6379",
      JWT_SECRET: "test-secret-key-min-32-characters-long",
      ALLOWED_ORIGINS: "http://localhost:3000",
      // OAuth config 隔離:本地 .env 已填真實 Google/LINE credentials,
      // 不覆寫會讓「未設定 → dev mock」相關測試在本地壞掉(CI 無 .env 不受影響)。
      // google 保持 your- placeholder(=未設定)維持既有 mock-form 測試;
      // line 給測試值(=已設定)讓真實 callback 流程可被 fetch-mock 測試。
      GOOGLE_CLIENT_ID: "your-google-client-id",
      GOOGLE_CLIENT_SECRET: "your-google-client-secret",
      LINE_CLIENT_ID: "test-line-client",
      LINE_CLIENT_SECRET: "test-line-secret",
    },
    coverage: {
      reporter: ["text", "json", "html"],
      exclude: ["node_modules/", "dist/"],
    },
  },
  resolve: {
    alias: {
      "@/*": path.resolve(__dirname, "./src/*"),
    },
    extensions: [".ts", ".js"],
  },
  esbuild: {
    target: "node18",
  },
});
