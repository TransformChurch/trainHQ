import { boolean, index, integer, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

// Onboarding chats (2026-12-23). Each chat is one team at one campus (e.g.
// Production at Lyndhurst) with its own email address,
// production.lyndhurst@transformchurch.app. Email sent to that address comes
// in through Cloudflare Email Routing (src/worker.ts email()), is filed into a
// conversation with the sender, and shows up as a chat on the Onboarding
// page. Staff replies from the page go out as ordinary emails from the same
// address. See artifacts/api-server/src/routes/onboarding.ts and
// lib/onboardingInbox.ts.
export const onboardingChatsTable = pgTable("onboarding_chats", {
  id: serial("id").primaryKey(),
  // Campus: "rutherford" | "lyndhurst" today; free text so more can be added.
  location: text("location").notNull(),
  // Team name as shown in the app, e.g. "Production".
  team: text("team").notNull(),
  // Local part of the chat's email address, lower case, e.g.
  // "production.lyndhurst". The domain is ONBOARDING_EMAIL_DOMAIN.
  address: text("address").notNull().unique(),
  // Sender name on replies, e.g. "Transform Church Production".
  senderName: text("sender_name").notNull().default(""),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

// Who can open a chat, by email address (so someone can be added before they
// have signed in to the site). notify: email them when a message comes in.
export const onboardingChatMembersTable = pgTable("onboarding_chat_members", {
  id: serial("id").primaryKey(),
  chatId: integer("chat_id").notNull().references(() => onboardingChatsTable.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  notify: boolean("notify").notNull().default(true),
}, (table) => [
  uniqueIndex("onboarding_chat_members_chat_email_idx").on(table.chatId, table.email),
  index("onboarding_chat_members_email_idx").on(table.email),
]);

// One conversation per outside person per chat, so every email from the same
// person lands in the same chat thread.
export const onboardingConversationsTable = pgTable("onboarding_conversations", {
  id: serial("id").primaryKey(),
  chatId: integer("chat_id").notNull().references(() => onboardingChatsTable.id, { onDelete: "cascade" }),
  contactEmail: text("contact_email").notNull(),
  contactName: text("contact_name").notNull().default(""),
  subject: text("subject").notNull().default(""),
  lastMessageAt: timestamp("last_message_at").notNull().defaultNow(),
  lastMessagePreview: text("last_message_preview").notNull().default(""),
  // True when the newest real message came in from the person and nobody
  // has answered it yet.
  needsReply: boolean("needs_reply").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  uniqueIndex("onboarding_conversations_chat_contact_idx").on(table.chatId, table.contactEmail),
  index("onboarding_conversations_chat_last_idx").on(table.chatId, table.lastMessageAt),
]);

export const onboardingMessagesTable = pgTable("onboarding_messages", {
  id: serial("id").primaryKey(),
  conversationId: integer("conversation_id").notNull().references(() => onboardingConversationsTable.id, { onDelete: "cascade" }),
  // "in" (from the person) | "out" (a staff reply)
  direction: text("direction").notNull(),
  // "message" | "auto_reply" (out of office etc.) | "bounce"
  kind: text("kind").notNull().default("message"),
  fromAddress: text("from_address").notNull().default(""),
  toAddress: text("to_address").notNull().default(""),
  subject: text("subject").notNull().default(""),
  // What the chat shows: the new text only, without quoted history or
  // signature lines.
  body: text("body").notNull().default(""),
  // The whole email as text, for "Show full email".
  fullText: text("full_text").notNull().default(""),
  // JSON array of { filename, size } -- attachments are kept in the raw
  // email (rawKey), not stored separately.
  attachments: text("attachments").notNull().default("[]"),
  // The email's Message-ID header, used to thread replies.
  messageId: text("message_id"),
  inReplyTo: text("in_reply_to"),
  references: text("references"),
  // Where the untouched email is saved in R2 (inbound only).
  rawKey: text("raw_key"),
  sentByUserId: text("sent_by_user_id").references(() => usersTable.id, { onDelete: "set null" }),
  // Outbound only: "sent" | "failed"
  sendStatus: text("send_status"),
  sendError: text("send_error"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("onboarding_messages_conversation_idx").on(table.conversationId, table.createdAt),
  index("onboarding_messages_message_id_idx").on(table.messageId),
]);

export type OnboardingChat = typeof onboardingChatsTable.$inferSelect;
export type OnboardingChatMember = typeof onboardingChatMembersTable.$inferSelect;
export type OnboardingConversation = typeof onboardingConversationsTable.$inferSelect;
export type OnboardingMessage = typeof onboardingMessagesTable.$inferSelect;
