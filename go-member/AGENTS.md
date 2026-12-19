# Go Member — 會員管理微服務

> 📁 **Monorepo 位置（2026-12-19）**：本專案位於 `atlas/` repo 的 `go-member/` 子目錄；指令請在 `go-member/` 目錄執行（或 `make -C go-member ...`），CI 位於根 `.github/workflows/go-member-*.yml`。下列路徑以 `go-member/` 為工作目錄。

> ⚠️ **工作流程規矩 (2026-08-21 強制)**: 所有變更必須 1) branch 2) make ci-full 全綠 3) PR + GitHub CI 全綠 4) merge。禁止直接 push main、禁止跳過 make ci-full。完整規矩見 [CONTRIBUTING.md](CONTRIBUTING.md)。
> 🔧 **部署到 iMac 前必讀**: `~/workspace/a2a-dev/docs/deployment/IMAC-DEPLOY-RUNBOOK.md`（iMac 連線/服務 SOP/工具位置/hermes CLI/常見坑）。部署順序與 SSOT 對位另見 `~/workspace/a2a-dev/docs/deployment/HERMES-ECOSYSTEM.md`。
**類型**: Node.js/TypeScript 商業化應用
**框架**: Fastify + Drizzle ORM + PostgreSQL + Redis
**協議**: OAuth 2.0 + OpenID Connect
**狀態**: Phase 1 MVP — 專案已初始化並驗證

---

## 快速啟動

```bash
# 1. 安裝依賴
npm install

# 2. 啟動基礎設施（PostgreSQL + Redis）
docker-compose up -d postgres redis

# 3. 設定環境變數
cp .env.example .env
# 編輯 .env（DATABASE_URL, JWT_SECRET 等必填）

# 4. 資料庫遷移
npm run db:generate   # 生成 migration 檔案（schema 變更後執行）
npm run db:migrate    # 應用 migration

# 5. 資料庫 seed（建立預設 OAuth client）
npm run db:seed

# 6. 開發模式
npm run dev           # http://localhost:8093

# 測試
npm run test:run      # 需要 PostgreSQL + Redis 運行中
npm run typecheck     # tsc --noEmit
npm run build         # 輸出到 dist/
```

---

## 核心事實

### 端口（契約唯一真相源）

- **REST**: `8093` (`MEMBER_REST_PORT`)
- **gRPC**: `50058` (`MEMBER_GRPC_PORT`)

**絕對禁止**: Hardcode 端口、手動修改 `.env.ports`(該檔已標註 STALE,僅供參考)
**正確做法**: 端口 SSOT 在 `src/config/index.ts`(PORT=8093 / GRPC_PORT=50058),
透過 `scripts/sync-settings-to-iMac.sh` / `scripts/sync-tier-permissions.sh` 同步跨服務設定

### 架構

```
Fastify Plugin (routes/) → Service (services/) → Repository (repositories/)
                                                ↓
                                          Drizzle ORM (db/schema.ts)
                                                ↓
                                          PostgreSQL / Redis
```

- **routes/**: Fastify plugin，處理 HTTP 輸入輸出，使用 zod 驗證
- **services/**: 業務邏輯（user、oauth、email）
- **repositories/**: 資料存取（user、session、oauth）
- **middleware/**: authenticate（Bearer token）、rate-limit（IP-based）
- **utils/**: crypto（Argon2id + JWT）、errors（AppError 標準格式）

**錯誤處理**: 集中於 `app.ts` errorHandler。throw AppError → 自動轉為標準 JSON 格式。非 AppError 的意外錯誤回傳 500（production 隱藏細節）。

### 資料庫

- **ORM**: Drizzle ORM + `pg` driver
- **Schema**: `src/db/schema.ts`（users、sessions、oauth_clients、oauth_authorization_codes）
- **Migration**: `drizzle-kit generate` 生成 SQL → `drizzle-kit migrate` 應用
- **Studio**: `npm run db:studio` 可視化瀏覽資料

### 測試

- **框架**: Vitest（`vitest.config.ts`）
- **單元測試**: `tests/unit/`（crypto、errors）— 無需資料庫
- **集成測試**: `tests/integration/` — **需要 PostgreSQL + Redis**
- **環境變數**: vitest.config.ts 內建 test env（DATABASE_URL 指向 `go_member_test`）

### 安全性要求

| 項目 | 要求 |
|------|------|
| Password Hashing | Argon2id, memory=65536, iterations=3, parallelism=4 |
| Email Token | UUID v4, 72 小時有效，一次性使用 |
| Session | HTTP-only, Secure, SameSite=Lax cookie |
| Rate Limiting | IP: 60 req/min；Email（login）: 5 req/min |
| HTTPS | HSTS header（helmet） |
| CORS | 只允許 `ALLOWED_ORIGINS` 設定的來源 |

### 錯誤回應格式

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "電子郵件格式無效",
    "field": "email"
  }
}
```

| HTTP Status | Error Code | 描述 |
|------------|-----------|------|
| 400 | VALIDATION_ERROR | 輸入驗證失敗 |
| 401 | INVALID_CREDENTIALS | 帳號或密碼錯誤 |
| 401 | EMAIL_NOT_VERIFIED | 電子郵件未驗證 |
| 403 | ACCOUNT_LOCKED | 帳戶已被鎖定 |
| 404 | USER_NOT_FOUND | 用戶不存在 |
| 409 | EMAIL_ALREADY_EXISTS | 電子郵件已被使用 |
| 429 | RATE_LIMIT_EXCEEDED | 請求過於頻繁 |
| 500 | INTERNAL_ERROR | 伺服器內部錯誤 |

---

## 契約優先開發（Contract-First）

所有跨服務 API 變更**必須**遵循此順序：

```
1. 更新契約    →   2. 同步契約    →   3. 實現 Handler → 4. 測試 → 5. 交接
   contracts/proto/     scripts/sync-*   src/routes/      npm test   contracts/HANDOFF.md
   member.proto
```

```bash
# 同步契約(目前:gRPC proto + tier-permissions + iMac 設定)
./scripts/sync-tier-permissions.sh     # tier 權限 SSOT(hermes-authz)
./scripts/sync-settings-to-iMac.sh     # iMac 端設定同步
```

> 註:2026-08-25 審計修正 — 原本文件引用的 `contracts/openapi/member-zenith.yaml`
> 與 `scripts/sync-contracts.sh` 不存在;實際契約來源為 `contracts/proto/member.proto`
> (gRPC) 與 `fixtures/tier-permissions.json`。REST API 以 `src/routes/*` 為實作真值。

---

## 禁止事項 (Anti-Patterns)

| 禁止事項 | 正確做法 |
|----------|----------|
| ❌ Hardcode 端口 | ✅ 使用環境變數 `process.env.PORT` |
| ❌ 手動修改 `.env.ports` | ✅ 改 `src/config/index.ts`(SSOT) |
| ❌ 直接修改契約後才改代碼 | ✅ 契約優先，更新契約後再改代碼 |
| ❌ 跳過 `openapi-generator validate` | ✅ 必須驗證契約 |
| ❌ 把 secret 寫進代碼 | ✅ 使用環境變數 |
| ❌ 使用 `as any`, `@ts-ignore` | ✅ strict TypeScript，正確處理類型 |

---

## Phase 規劃

### Phase 1 — MVP（已完成）
- [x] 專案初始化（Fastify + TypeScript + Drizzle + PostgreSQL）
- [x] 用戶註冊（email + 密碼）
- [x] Email 驗證流程
- [x] 用戶登入（email + 密碼，失敗鎖定）
- [x] OAuth 2.0 Authorization Code Flow
- [x] 個人資料管理
- [x] Session 管理（Redis）
- [x] Rate Limiting
- [x] Docker 部署配置

### Phase 2 — 第三方登入
- [ ] Google OAuth 整合
- [ ] 會員等级系統
- [ ] Webhook 與支付系統整合

---

## 相關文檔

- [docs/PRD.md](docs/PRD.md) — 產品需求文檔
- [contracts/proto/member.proto](contracts/proto/member.proto) — gRPC 契約(跨服務 SSOT)
- [contracts/HANDOFF.md](contracts/HANDOFF.md) — AI 交接報告
- [src/config/index.ts](src/config/index.ts) — 端口/環境變數 SSOT
