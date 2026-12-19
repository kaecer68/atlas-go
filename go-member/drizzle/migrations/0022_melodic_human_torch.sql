ALTER TABLE "oauth_authorization_codes" ADD COLUMN "code_challenge" varchar(255);--> statement-breakpoint
ALTER TABLE "oauth_authorization_codes" ADD COLUMN "code_challenge_method" varchar(10);