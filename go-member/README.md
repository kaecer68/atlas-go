# Go Member — 會員管理微服務

**類型**: Node.js/TypeScript 商業化應用  
**框架**: Fastify + Drizzle ORM + PostgreSQL  
**協議**: OAuth 2.0 + OpenID Connect  
**狀態**: Phase 1 MVP — 專案已初始化

---

## 快速開始

### 環境需求

- Node.js 22 LTS
- PostgreSQL 16
- Redis 7

### 本地開發

#### 方式一：使用 Docker Compose（推薦）

```bash
# 1. 安裝依賴
npm install

# 2. 設定環境變數
cp .env.example .env
# 編輯 .env 設定資料庫、Redis、SMTP 等

# 3. 啟動資料庫和 Redis
docker-compose up -d postgres redis

# 4. 執行資料庫遷移
npm run db:migrate

# 5. 執行資料庫 seed（建立預設 OAuth client）
npm run db:seed

# 6. 啟動開發伺服器
npm run dev
```

#### 方式二：使用本地 PostgreSQL 和 Redis

```bash
# 1. 安裝 PostgreSQL 16（macOS）
brew install postgresql@16
brew services start postgresql@16

# 2. 安裝 Redis（macOS）
brew install redis
brew services start redis

# 3. 建立資料庫
/usr/local/opt/postgresql@16/bin/psql -U $(whoami) -d postgres -c "CREATE DATABASE go_member;"

# 4. 更新 .env 中的 DATABASE_URL
# DATABASE_URL=postgresql://$(whoami)@localhost:5432/go_member

# 5. 安裝依賴並執行遷移
npm install
npm run db:migrate
npm run db:seed

# 6. 啟動開發伺服器
npm run dev
```

伺服器將在 `http://localhost:8093` 啟動。

### 使用 Docker 部署

```bash
# 啟動所有服務（包含 PostgreSQL + Redis + app）
docker-compose up -d

# 執行資料庫遷移
docker-compose exec app npm run db:migrate

# 執行資料庫 seed
docker-compose exec app npm run db:seed
```

### 測試

```bash
# 執行所有測試
npm test

# 執行測試並產生 coverage 報告
npm run test:coverage
```

---

## API 文件

### Public Endpoints

| Method | Path | 描述 |
|--------|------|------|
| GET | `/health` | 健康檢查 |
| POST | `/api/v1/auth/register` | 用戶註冊 |
| GET | `/api/v1/auth/verify-email` | 驗證 Email |
| POST | `/api/v1/auth/login` | 用戶登入 |
| POST | `/api/v1/auth/refresh` | 刷新 Access Token |
| POST | `/api/v1/auth/logout` | 登出 |
| GET | `/oauth/authorize` | OAuth 授權頁面 |
| POST | `/oauth/token` | 交換 Access Token |
| GET | `/oauth/userinfo` | 取得用戶資訊 |
| GET | `/.well-known/openid-configuration` | OIDC 設定 |

### Protected Endpoints（需要 Bearer Token）

| Method | Path | 描述 |
|--------|------|------|
| GET | `/api/v1/profile` | 取得個人資料 |
| PATCH | `/api/v1/profile` | 更新個人資料 |
| POST | `/api/v1/auth/change-password` | 變更密碼 |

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

---

## 專案結構

```
go-member/
├── src/
│   ├── app.ts                    # Fastify app 初始化
│   ├── server.ts                 # 伺服器入口
│   ├── config/                   # 環境變數校驗
│   ├── db/                       # Drizzle ORM 設定
│   │   ├── index.ts             # 資料庫連線
│   │   ├── schema.ts            # 資料表定義
│   │   ├── redis.ts             # Redis 連線
│   │   └── seed.ts              # 資料庫 seed
│   ├── repositories/             # 資料存取層
│   │   ├── user.repository.ts
│   │   ├── session.repository.ts
│   │   └── oauth.repository.ts
│   ├── services/                 # 業務邏輯層
│   │   ├── user.service.ts
│   │   ├── email.service.ts
│   │   └── oauth.service.ts
│   ├── routes/                   # API 路由
│   │   ├── auth.ts
│   │   ├── profile.ts
│   │   ├── oauth.ts
│   │   └── health.ts
│   ├── middleware/               # 中間件
│   │   ├── authenticate.ts
│   │   └── rate-limit.ts
│   └── utils/                    # 工具函數
│       ├── crypto.ts            # 密碼哈希、Token 生成
│       └── errors.ts            # 錯誤類別定義
├── tests/                        # 測試
│   ├── unit/                     # 單元測試
│   └── integration/              # 集成測試
├── drizzle/                      # 遷移檔案
├── Dockerfile
├── docker-compose.yaml
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

---

## 核心事實

### 端口（契約唯一真相源）

- **REST**: `8093` (`MEMBER_REST_PORT`)
- **gRPC**: `50058` (`MEMBER_GRPC_PORT`)

**絕對禁止**: Hardcode 端口，手動修改 `.env.ports`

**正確做法**: 端口 SSOT 在 `src/config/index.ts`(PORT=8093 / GRPC_PORT=50058);`.env.ports` 已標註 STALE

### 契約優先開發（Contract-First）

所有 API 變更必須遵循此順序：

```
1. 更新契約    →   2. 驗證契約    →   3. 生成代碼
   contracts/        openapi-generator    npm run codegen
   openapi/
   member.proto(gRPC)
          ↓
4. 實現 Handler   →   5. 測試   →   6. 交接
   src/routes/          npm test    contracts/HANDOFF.md
```

### 安全性要求

| 項目 | 要求 |
|------|------|
| Password Hashing | Argon2id, memory=65536, iterations=3, parallelism=4 |
| Email Token | UUID v4, 72 小時有效，一次性使用 |
| Session | HTTP-only, Secure, SameSite=Lax cookie |
| Rate Limiting | 同一 IP：60 req/min；同一 email：5 req/min（login） |
| HTTPS | 強制，Strict-Transport-Security header |
| CORS | 只允許已註冊的 redirect_uri |

---

## 相關文檔

- [docs/PRD.md](docs/PRD.md) — 產品需求文檔
- [docs/membership.md](docs/membership.md) — 贊助者制度（會員 dashboard）
- [docs/consulting-service.md](docs/consulting-service.md) — 機器人諮詢範圍與邊界（白銀+）
- [docs/vip-room.md](docs/vip-room.md) — VIP 聊天室使用規範（黃金+）
- [docs/private-bot.md](docs/private-bot.md) — 自架 bot 整合指南（尊榮）
- [contracts/proto/member.proto](contracts/proto/member.proto) — gRPC 契約
- [AGENTS.md](AGENTS.md) — AI 代理指引
