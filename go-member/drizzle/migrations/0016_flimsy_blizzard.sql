CREATE TYPE "public"."vip_room_status" AS ENUM('pending', 'active', 'expired', 'closed');--> statement-breakpoint
CREATE TABLE "vip_rooms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"tier" "membership_tier" NOT NULL,
	"channel_id" varchar(100),
	"invite_link" text,
	"status" "vip_room_status" DEFAULT 'pending' NOT NULL,
	"notify_sent_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "vip_rooms" ADD CONSTRAINT "vip_rooms_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "vip_rooms_user_id_unique" ON "vip_rooms" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "vip_rooms_status_idx" ON "vip_rooms" USING btree ("status");