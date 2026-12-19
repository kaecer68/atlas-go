ALTER TABLE "membership_tiers" ADD COLUMN "display_name" varchar(50);--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "cycle" varchar(20) DEFAULT 'monthly' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "payment_method" varchar(30) DEFAULT 'bank_transfer' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "trial_ends_at" timestamp with time zone;