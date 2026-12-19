-- ============================================================================
-- Migration 0014: Phase 0 — 多平台綁定
-- ============================================================================
--   - auth_provider enum: 加入 'telegram' / 'discord'(LINE 群組/客服 + TG/Discord 社群)
--   - 新增 user_platforms 表: 一個 user 可同時綁多平台(UNIQUE(platform, platform_user_id))
--     取代 users.provider 單一綁定; users.provider 保留作「登入主平台」(向下相容)
--
-- 注意:
--   ALTER TYPE ADD VALUE 不能在 transaction 內跑(避免在 BEGIN..COMMIT 包圍)
--   drizzle-kit 0.20+ 不會對 ALTER TYPE 開 transaction(自動跳過),安全
--   若用舊版,手動跑 `drizzle-kit migrate` 前先 SET LOCAL session_replication_role = replica; 也可規避

-- 擴充 auth_provider enum(IF NOT EXISTS 確保重複跑不報錯)
ALTER TYPE auth_provider ADD VALUE IF NOT EXISTS 'telegram';
ALTER TYPE auth_provider ADD VALUE IF NOT EXISTS 'discord';

-- 新增 user_platforms 表
CREATE TABLE IF NOT EXISTS "user_platforms" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "platform" varchar(20) NOT NULL,
  "platform_user_id" varchar(255) NOT NULL,
  "display_name" varchar(100),
  "linked_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "user_platforms_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE
);

-- 唯一性: 同一個 platform 內 platform_user_id 不能綁兩個帳號
CREATE UNIQUE INDEX IF NOT EXISTS "user_platforms_platform_uid_unique" ON "user_platforms" ("platform","platform_user_id");

-- 加速查詢: 依 user_id 列舉已綁定平台
CREATE INDEX IF NOT EXISTS "user_platforms_user_id_idx" ON "user_platforms" ("user_id");
