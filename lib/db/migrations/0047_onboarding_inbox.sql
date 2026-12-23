-- Onboarding chats (2026-12-23): one email address per team per campus,
-- incoming email filed into chat conversations, replies sent from the app.
-- See lib/db/src/schema/onboardingInbox.ts. Additive only, safe to run more
-- than once.
CREATE TABLE IF NOT EXISTS "onboarding_chats" (
  "id" serial PRIMARY KEY NOT NULL,
  "location" text NOT NULL,
  "team" text NOT NULL,
  "address" text NOT NULL,
  "sender_name" text DEFAULT '' NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "onboarding_chats_address_unique" UNIQUE("address")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "onboarding_chat_members" (
  "id" serial PRIMARY KEY NOT NULL,
  "chat_id" integer NOT NULL REFERENCES "onboarding_chats"("id") ON DELETE CASCADE,
  "email" text NOT NULL,
  "notify" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "onboarding_chat_members_chat_email_idx" ON "onboarding_chat_members" USING btree ("chat_id","email");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "onboarding_chat_members_email_idx" ON "onboarding_chat_members" USING btree ("email");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "onboarding_conversations" (
  "id" serial PRIMARY KEY NOT NULL,
  "chat_id" integer NOT NULL REFERENCES "onboarding_chats"("id") ON DELETE CASCADE,
  "contact_email" text NOT NULL,
  "contact_name" text DEFAULT '' NOT NULL,
  "subject" text DEFAULT '' NOT NULL,
  "last_message_at" timestamp DEFAULT now() NOT NULL,
  "last_message_preview" text DEFAULT '' NOT NULL,
  "needs_reply" boolean DEFAULT false NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "onboarding_conversations_chat_contact_idx" ON "onboarding_conversations" USING btree ("chat_id","contact_email");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "onboarding_conversations_chat_last_idx" ON "onboarding_conversations" USING btree ("chat_id","last_message_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "onboarding_messages" (
  "id" serial PRIMARY KEY NOT NULL,
  "conversation_id" integer NOT NULL REFERENCES "onboarding_conversations"("id") ON DELETE CASCADE,
  "direction" text NOT NULL,
  "kind" text DEFAULT 'message' NOT NULL,
  "from_address" text DEFAULT '' NOT NULL,
  "to_address" text DEFAULT '' NOT NULL,
  "subject" text DEFAULT '' NOT NULL,
  "body" text DEFAULT '' NOT NULL,
  "full_text" text DEFAULT '' NOT NULL,
  "attachments" text DEFAULT '[]' NOT NULL,
  "message_id" text,
  "in_reply_to" text,
  "references" text,
  "raw_key" text,
  "sent_by_user_id" text REFERENCES "users"("id") ON DELETE SET NULL,
  "send_status" text,
  "send_error" text,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "onboarding_messages_conversation_idx" ON "onboarding_messages" USING btree ("conversation_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "onboarding_messages_message_id_idx" ON "onboarding_messages" USING btree ("message_id");
--> statement-breakpoint
-- Server-only tables: RLS on with no policies, like every other public table.
ALTER TABLE "onboarding_chats" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "onboarding_chat_members" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "onboarding_conversations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "onboarding_messages" ENABLE ROW LEVEL SECURITY;
