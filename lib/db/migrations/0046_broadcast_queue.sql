-- Background sending for Messaging (2026-12-16). A send now writes one row
-- per recipient and is worked through in the background, so sends of up to
-- 10,000 people survive a restart without messaging anyone twice. See
-- artifacts/api-server/src/lib/broadcastSender.ts. Additive only, safe to
-- run more than once.
ALTER TABLE "group_broadcasts" ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'done' NOT NULL;
--> statement-breakpoint
ALTER TABLE "group_broadcasts" ADD COLUMN IF NOT EXISTS "status_detail" text;
--> statement-breakpoint
ALTER TABLE "group_broadcasts" ADD COLUMN IF NOT EXISTS "skipped_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "group_broadcasts" ADD COLUMN IF NOT EXISTS "finished_at" timestamp;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "group_broadcast_recipients" (
  "id" serial PRIMARY KEY NOT NULL,
  "broadcast_id" integer NOT NULL REFERENCES "group_broadcasts"("id") ON DELETE CASCADE,
  "name" text DEFAULT '' NOT NULL,
  "contact" text DEFAULT '' NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "error" text,
  "claimed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "group_broadcast_recipients_broadcast_status_idx" ON "group_broadcast_recipients" USING btree ("broadcast_id","status");
--> statement-breakpoint
-- Server-only table: RLS on with no policies, like every other public table.
ALTER TABLE "group_broadcast_recipients" ENABLE ROW LEVEL SECURITY;
