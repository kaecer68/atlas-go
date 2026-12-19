# go-member PRD — 會員管理微服務

## 1. Concept & Vision

go-member 是獨立部署的會員管理微服務，承擔所有商業產品的用戶管理基礎設施。採用 OAuth 2.0 + OpenID Connect 標準，讓其他應用（goluck-client、goluck-admin）可以通過標準協議進行身份認證和授權。

設計理念：**企業級可靠性 × 開發者友好 × 合規優先**

---

## 2. System Architecture

### 2.1 技術棧

| 層 | 技術選擇 | 理由 |
|---|---------|------|
| Runtime | Node.js 22 LTS | 生態豐富、團隊熟悉 |
| Framework | Fastify | 高效能、 schema-first、內建驗證 |
| Language | TypeScript (strict) | 類型安全、減少錯誤 |
| Database | PostgreSQL 16 | 關聯式數據、可靠性高 |
| ORM | Drizzle ORM | 類型安全、遷移清晰、效能佳 |
| Auth Protocol | OAuth 2.0 + OIDC | 標準化、其他應用易整合 |
| Password Hashing | Argon2 | 目前最安全的密碼哈希演算法 |
| Email Service | Nodemailer ( SMTP) | 通用、支持模板 |
| Cache | Redis | Session 存储、速率限制 |
| Deployment | Docker + Docker Compose | 一致性、可重現 |

### 2.2 部署架構

```
                              ┌─────────────────┐
                              │   go-member     │
                              │  member.goluck.com │
┌──────────────┐              │                 │
│ goluck-client│              │  ┌───────────┐ │
│  (用戶端)    │────────OAuth──│  │  Auth     │ │
└──────────────┘              │  │  Server   │ │
                              │  └───────────┘ │
┌──────────────┐              │                 │
│ goluck-admin │              │  ┌───────────┐ │
│  (管理後台)  │────────OAuth──│  │  User     │ │
└──────────────┘              │  │  Service  │ │
                              │  └───────────┘ │
                              └────────┬────────┘
                                       │
                              ┌────────▼────────┐
                              │   PostgreSQL     │
                              │   (用戶數據)     │
                              └─────────────────┘
```

### 2.3 子網域配置

- `member.goluck.com` — 會員服務主體
- `member.goluck.com/auth` — 登入/註冊 UI
- `member.goluck.com/api/v1` — REST API
- `member.goluck.com/.well-known/openid-configuration` — OIDC Metadata

---

## 3. Functionality Specification

### 3.1 核心功能

#### 3.1.1 用戶註冊 (User Registration)

| 功能 | 描述 |
|------|------|
| Email 註冊 | 輸入 email + 密碼，發送驗證郵件 |
| 驗證郵件 | 點擊連結完成 email 驗證，72 小時有效 |
| 註冊歡迎郵件 | 驗證成功後發送歡迎郵件 |
| 第三方註冊 | Google OAuth（Phase 2） |

**用戶註冊流程：**
```
1. 用戶提交 email + 密碼
2. 服務端校驗格式（email 格式、密碼強度）
3. 檢查 email 是否已存在（存在返回友好錯誤）
4. 生成 email verification token (UUID v4)
5. 發送驗證郵件到用戶 email
6. 用戶點擊連結 → /verify?token=xxx
7. 驗證 token，更新用戶狀態為 verified
8. 返回成功，用戶可登入
```

#### 3.1.2 用戶登入 (User Login)

| 功能 | 描述 |
|------|------|
| Email + 密碼登入 | 標準登入方式 |
| 記住登入狀態 | 7 天內自動登入（refresh token） |
| 登入失敗鎖定 | 5 次失敗後鎖定 15 分鐘 |
| 第三方登入 | Google OAuth（Phase 2） |

**登入流程：**
```
1. 用戶提交 email + 密碼
2. 檢查是否被鎖定（是被鎖定返回剩餘時間）
3. 校驗 email 是否存在（不存在返回一般錯誤，防用戶枚舉）
4. 校驗密碼（Argon2 比對）
5. 密碼錯誤：記錄失敗次數，達到閾值鎖定帳戶
6. 密碼正確：生成 access_token (15min) + refresh_token (7d)
7. 返回 token pair
```

#### 3.1.3 OAuth 2.0 授權 (OAuth 2.0 Authorization)

| 功能 | 描述 |
|------|------|
| Authorization Code Flow | 標準流程，安全性最高 |
| Token 刷新 | Refresh token 換取新 access token |
| Token 撤回 | 用戶可撤銷 refresh token |
| Scopes | `openid`, `profile`, `email` |

**OAuth 流程（給其他應用調用）：**
```
1. 其他應用（goluck-client） redirect 到：
   member.goluck.com/oauth/authorize?
     client_id=xxx&
     redirect_uri=xxx&
     scope=openid profile email&
     state=xxx&
     response_type=code

2. 用戶在 go-member 登入（如果未登入）

3. 用戶授權 scope

4. go-member redirect 回：
   redirect_uri?code=xxx&state=xxx

5. 其他應用用 code 換 token：
   POST /oauth/token
   { code, client_id, client_secret }

6. 返回：
   { access_token, refresh_token, id_token, expires_in }
```

#### 3.1.4 個人資料管理 (Profile Management)

| 功能 | 描述 |
|------|------|
| 獲取個人資料 | GET /api/v1/profile |
| 更新個人資料 | PATCH /api/v1/profile（display_name, avatar_url） |
| 修改密碼 | 需要輸入當前密碼 |
| 刪除帳戶 | 軟刪除，30 天後彻底刪除 |

#### 3.1.5 會員等级 (Membership Tiers)

| 等級 | 描述 | 權限 |
|------|------|------|
| Free | 免費用戶 | 基本功能限制 |
| Basic | 月付費 | 標準配額 |
| Pro | 月/年度付費 | 進階功能 + 優先支援 |

| 功能 | 描述 |
|------|------|
| 查看會員狀態 | 用戶可查看當前等級、過期時間 |
| 升級/降級 | 透過 webhooks 與支付系統整合（Phase 2） |

### 3.2 API Endpoints

#### Public Endpoints (不需要認證)

| Method | Path | 描述 |
|--------|------|------|
| POST | /api/v1/auth/register | 用戶註冊 |
| POST | /api/v1/auth/login | 用戶登入 |
| POST | /api/v1/auth/verify-email | 驗證 email |
| POST | /api/v1/auth/forgot-password | 忘記密碼（發送重置郵件） |
| POST | /api/v1/auth/reset-password | 重置密碼 |
| GET | /.well-known/openid-configuration | OIDC Metadata |
| GET | /.well-known/jwks.json | JSON Web Key Set |

#### Protected Endpoints (需要 Bearer Token)

| Method | Path | 描述 |
|--------|------|------|
| GET | /api/v1/profile | 獲取個人資料 |
| PATCH | /api/v1/profile | 更新個人資料 |
| POST | /api/v1/auth/logout | 登出（撤回 token） |
| POST | /api/v1/auth/refresh | 刷新 access_token |
| GET | /api/v1/membership | 查看會員狀態 |

#### OAuth Endpoints

| Method | Path | 描述 |
|--------|------|------|
| GET | /oauth/authorize | 授權頁面 |
| POST | /oauth/token | 換取 access token |
| POST | /oauth/revoke | 撤回 token |
| GET | /oauth/userinfo | 獲取用戶信息（OIDC） |

### 3.3 資料模型

#### users

| Column | Type | Constraints |
|--------|------|-------------|
| id | UUID | PK, default gen_random_uuid() |
| email | VARCHAR(255) | UNIQUE, NOT NULL |
| password_hash | VARCHAR(255) | NULL（第三方登入無密碼） |
| display_name | VARCHAR(100) | NULL |
| avatar_url | VARCHAR(500) | NULL |
| email_verified | BOOLEAN | DEFAULT false |
| verification_token | UUID | NULL |
| verification_token_expires | TIMESTAMP | NULL |
| locked_until | TIMESTAMP | NULL |
| login_attempts | INT | DEFAULT 0 |
| membership_tier | ENUM('free', 'basic', 'pro') | DEFAULT 'free' |
| membership_expires_at | TIMESTAMP | NULL |
| created_at | TIMESTAMP | DEFAULT NOW() |
| updated_at | TIMESTAMP | DEFAULT NOW() |
| deleted_at | TIMESTAMP | NULL（軟刪除） |

#### sessions

| Column | Type | Constraints |
|--------|------|-------------|
| id | UUID | PK |
| user_id | UUID | FK → users.id |
| refresh_token_hash | VARCHAR(255) | NOT NULL |
| user_agent | VARCHAR(500) | NULL |
| ip_address | VARCHAR(45) | NULL |
| expires_at | TIMESTAMP | NOT NULL |
| created_at | TIMESTAMP | DEFAULT NOW() |

#### oauth_clients

| Column | Type | Constraints |
|--------|------|-------------|
| id | UUID | PK |
| client_id | VARCHAR(100) | UNIQUE, NOT NULL |
| client_secret_hash | VARCHAR(255) | NOT NULL |
| name | VARCHAR(100) | NOT NULL |
| redirect_uris | TEXT[] | NOT NULL |
| scopes | TEXT[] | DEFAULT '{openid,profile,email}' |
| created_at | TIMESTAMP | DEFAULT NOW() |

#### oauth_authorization_codes

| Column | Type | Constraints |
|--------|------|-------------|
| id | UUID | PK |
| client_id | UUID | FK → oauth_clients.id |
| user_id | UUID | FK → users.id |
| code_hash | VARCHAR(255) | NOT NULL |
| redirect_uri | VARCHAR(500) | NOT NULL |
| scopes | TEXT[] | NOT NULL |
| expires_at | TIMESTAMP | NOT NULL |
| used | BOOLEAN | DEFAULT false |

### 3.4 安全性要求

| 項目 | 要求 |
|------|------|
| Password Hashing | Argon2id, memory=65536, iterations=3, parallelism=4 |
| Email Token | UUID v4, 72 小時有效，一次性使用 |
| Session | HTTP-only, Secure, SameSite=Lax cookie |
| Rate Limiting | 同一 IP：60 req/min；同一 email：5 req/min（login） |
| HTTPS | 強制，Strict-Transport-Security header |
| CORS | 只允許已註冊的 redirect_uri |

---

## 4. Email Templates

### 4.1 驗證郵件 (Email Verification)
```
Subject: 驗證您的 Goluck 帳戶

歡迎加入 Goluck！

請點擊以下連結驗證您的電子郵件地址：
[驗證連結]

此連結將在 72 小時後過期。

如果您沒有註冊 Goluck 帳戶，請忽略此郵件。
```

### 4.2 歡迎郵件 (Welcome Email)
```
Subject: 歡迎來到 Goluck！

恭喜！您的帳戶已驗證成功。

立即開始探索：
[前往 Goluck]

如有任何問題，歡迎回覆此郵件。
```

### 4.3 密碼重置郵件 (Password Reset)
```
Subject: 重置您的 Goluck 密碼

我們收到了您的密碼重置請求。

點擊以下連結設定新密碼：
[重置連結]

此連結將在 1 小時後過期。

如果您沒有請求重置密碼，請忽略此郵件。
```

---

## 5. Error Responses

所有錯誤使用標準 JSON 格式：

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
|-------------|-----------|------|
| 400 | VALIDATION_ERROR | 輸入驗證失敗 |
| 401 | INVALID_CREDENTIALS | 帳號或密碼錯誤 |
| 401 | EMAIL_NOT_VERIFIED | 電子郵件未驗證 |
| 403 | ACCOUNT_LOCKED | 帳戶已被鎖定 |
| 404 | USER_NOT_FOUND | 用戶不存在 |
| 409 | EMAIL_ALREADY_EXISTS | 電子郵件已被使用 |
| 429 | RATE_LIMIT_EXCEEDED | 請求過於頻繁 |
| 500 | INTERNAL_ERROR | 伺服器內部錯誤 |

---

## 6. Phase Planning

### Phase 1 — MVP（本次開發）
- [ ] 專案初始化（Fastify + TypeScript + Drizzle + PostgreSQL）
- [ ] 用戶註冊（email + 密碼）
- [ ] Email 驗證流程
- [ ] 用戶登入（email + 密碼）
- [ ] OAuth 2.0 Authorization Code Flow
- [ ] 個人資料管理
- [ ] Session 管理（Redis）
- [ ] Rate Limiting
- [ ] Docker 部署配置

### Phase 2 — 第三方登入
- [ ] Google OAuth 整合
- [ ] 會員等级系統
- [ ] Webhook 與支付系統整合

---

## 7. 非功能性需求

| 項目 | 目標 |
|------|------|
| Response Time | P95 < 200ms |
| Availability | 99.9% |
| Security | OWASP Top 10 防治 |
| Scalability | 可水平擴展 |
| Observability | Structured logging + metrics |

---

## 8. Testing Strategy

| 測試類型 | 覆蓋目標 |
|---------|---------|
| Unit Tests | 業務邏輯（密碼驗證、token 生成） |
| Integration Tests | API endpoints、資料庫操作 |
| E2E Tests | 完整登入/註冊流程 |
| Security Tests | SQL injection、XSS、CSRF |

---

## 9. File Structure

```
go-member/
├── docs/
│   └── PRD.md
├── src/
│   ├── app.ts                    # Fastify app 初始化
│   ├── server.ts                 # 伺服器入口
│   ├── config/
│   │   └── index.ts              # 環境變數校驗
│   ├── routes/
│   │   ├── auth.ts              # 認證相關路由
│   │   ├── profile.ts           # 個人資料路由
│   │   ├── oauth.ts             # OAuth 路由
│   │   └── health.ts            # 健康檢查
│   ├── services/
│   │   ├── user.service.ts
│   │   ├── session.service.ts
│   │   ├── email.service.ts
│   │   └── oauth.service.ts
│   ├── repositories/
│   │   ├── user.repository.ts
│   │   └── session.repository.ts
│   ├── schemas/
│   │   └── index.ts             # Drizzle schemas
│   ├── middleware/
│   │   ├── rate-limit.ts
│   │   └── authenticate.ts
│   ├── utils/
│   │   ├── crypto.ts            # 密碼哈希、token 生成
│   │   └── errors.ts            # 錯誤類別定義
│   └── types/
│       └── index.ts
├── tests/
│   ├── unit/
│   └── integration/
├── drizzle/
│   └── migrations/
├── Dockerfile
├── docker-compose.yaml
├── .env.example
├── package.json
└── tsconfig.json
```

---

## 10. Environment Variables

```env
# Application
NODE_ENV=development
PORT=3000

# Database
DATABASE_URL=postgresql://user:password@localhost:5432/go_member

# Redis
REDIS_URL=redis://localhost:6379

# Email
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=noreply@goluck.com
SMTP_PASS=xxx
EMAIL_FROM="Goluck <noreply@goluck.com>"

# JWT (for internal operations)
JWT_SECRET=xxx

# CORS
ALLOWED_ORIGINS=https://goluck.com,https://admin.goluck.com

# OAuth (for building redirect URIs)
BASE_URL=https://member.goluck.com
```