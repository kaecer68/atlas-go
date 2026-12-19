CREATE TYPE "public"."vip_room_pool_status" AS ENUM('available', 'assigned', 'disabled');--> statement-breakpoint
CREATE TABLE "vip_room_pool" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_id" varchar(100) NOT NULL,
	"title" varchar(128),
	"status" "vip_room_pool_status" DEFAULT 'available' NOT NULL,
	"assigned_to" uuid,
	"assigned_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vip_room_pool_channel_id_unique" UNIQUE("channel_id")
);
--> statement-breakpoint
ALTER TABLE "vip_room_pool" ADD CONSTRAINT "vip_room_pool_assigned_to_users_id_fk" FOREIGN KEY ("assigned_to") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "vip_room_pool_status_idx" ON "vip_room_pool" USING btree ("status");