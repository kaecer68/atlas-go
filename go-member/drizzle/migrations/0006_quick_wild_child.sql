CREATE TABLE "membership_tiers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tier_id" varchar(50) NOT NULL,
	"name" varchar(100) NOT NULL,
	"description" text,
	"discount" integer DEFAULT 0 NOT NULL,
	"discount_description" text,
	"commission_rate" integer DEFAULT 0 NOT NULL,
	"commission_description" text,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "membership_tiers_tier_id_unique" UNIQUE("tier_id")
);
