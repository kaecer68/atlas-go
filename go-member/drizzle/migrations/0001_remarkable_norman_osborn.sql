CREATE TYPE "public"."membership_status" AS ENUM('active', 'expired', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."membership_tier" AS ENUM('free', 'basic', 'pro');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('user', 'admin');--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "membership_tier" DROP DEFAULT;
ALTER TABLE "users" ALTER COLUMN "membership_tier" SET DATA TYPE "public"."membership_tier" USING "membership_tier"::"public"."membership_tier";
ALTER TABLE "users" ALTER COLUMN "membership_tier" SET DEFAULT 'free';
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "reset_token" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "reset_token_expires" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "role" "public"."user_role" DEFAULT 'user' NOT NULL;
