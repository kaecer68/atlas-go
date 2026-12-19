ALTER TABLE "users" ADD COLUMN "locale" varchar(10);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "timezone" varchar(50);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "persona_weights" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "tone_preferences" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "blocked_styles" text[];