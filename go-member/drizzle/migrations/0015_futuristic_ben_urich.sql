ALTER TYPE "public"."membership_tier" ADD VALUE 'platinum';--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "mcp_plan" varchar(20) DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "mcp_plan" varchar(20) DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "mcp_expires_at" timestamp with time zone;