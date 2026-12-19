// ESLint 9 flat config
// 用 typescript-eslint 的 recommended preset,加上對本專案有用的規則
// 採用 strict-but-pragmatic — 不一次收緊到零 warning,先建立 baseline

import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // 全域 ignores
  {
    ignores: [
      "node_modules/",
      "dist/",
      "drizzle/migrations/",
      "coverage/",
      "*.config.js",
      "*.config.ts",
      "tests/**",
      // 瀏覽器端 JS,用瀏覽器 globals,不用 Node TS 規則
      "src/public/**/*.js",
    ],
  },

  // JS baseline + TS recommended
  js.configs.recommended,
  ...tseslint.configs.recommended,

  // 本專案規則調整
  {
    files: ["src/**/*.ts"],
    rules: {
      // 實用性調整:not 一切 TS recommended warning 都要立即修
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // 寬鬆處理:grpc 與 protobufjs 等原生 binding 強制需要 any,
      // 嚴格化會影響 ~50 個位置且無實質安全收益。
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      // 寬鬆處理:seed / db scripts / grpc 啟動訊息需要 console。
      "no-console": "off",
      // 真正有價值的 hygiene:
      "@typescript-eslint/consistent-type-imports": "warn",
      // TODO(Phase 2): 啟用需要 type info 的 rules,需加 parserOptions.project
      //   "@typescript-eslint/no-floating-promises"
      //   "@typescript-eslint/no-misused-promises"
      //   "@typescript-eslint/await-thenable"
      //   "@typescript-eslint/return-await"
    },
  },

  // 設定檔可寬鬆(很多 require/JSON)
  {
    files: ["drizzle.config.ts", "vitest.config.ts"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
);
