CREATE TYPE "public"."vip_platform" AS ENUM('telegram', 'discord');--> statement-breakpoint
ALTER TABLE "vip_room_pool" ADD COLUMN "platform" "vip_platform" DEFAULT 'telegram' NOT NULL;--> statement-breakpoint
ALTER TABLE "vip_rooms" ADD COLUMN "platform" "vip_platform" DEFAULT 'telegram' NOT NULL;--> statement-breakpoint
ALTER TABLE "vip_room_pool" DROP CONSTRAINT "vip_room_pool_channel_id_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "vip_room_pool_platform_channel_id_unique" ON "vip_room_pool" USING btree ("platform","channel_id");--> statement-breakpoint
CREATE INDEX "vip_room_pool_platform_status_idx" ON "vip_room_pool" USING btree ("platform","status");--> statement-breakpoint
CREATE INDEX "vip_rooms_platform_idx" ON "vip_rooms" USING btree ("platform");
