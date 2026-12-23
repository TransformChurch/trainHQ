// Onboarding chats: turns incoming email into chat messages and sends staff
// replies back out as email. The HTTP routes are in routes/onboarding.ts; the
// Cloudflare side (receiving the email and saving the raw copy to R2) is the
// email() handler in src/worker.ts.
//
// Threading, both ways:
// - Replies we send carry In-Reply-To/References pointing at the person's
//   last email, plus our own Message-ID, so their mail app keeps one thread.
// - An incoming email is filed by, in order: a Message-ID it replies to that
//   we know, then the sender's address within the chat it was sent to. There
//   is one conversation per person per chat, so the second rule alone keeps
//   threads together even when a mail app drops the threading headers.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import PostalMime from "postal-mime";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  db,
  onboardingChatMembersTable,
  onboardingChatsTable,
  onboardingConversationsTable,
  onboardingMessagesTable,
  usersTable,
  type OnboardingChat,
  type OnboardingConversation,
  type User,
} from "@workspace/db";
import { emailButton, sendEmail, siteUrl } from "./email";
import { summarizeWaiting, type WaitingSummary } from "./onboardingSummary";

export const LOCATIONS = ["rutherford", "lyndhurst"] as const;

export function inboxDomain(): string {
  const value = (process.env.ONBOARDING_EMAIL_DOMAIN ?? "").trim().toLowerCase();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value) ? value : "transformchurch.app";
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in onboardingInbox.test.ts)

// Chat addresses: lower case letters, digits, dots, dashes and underscores,
// not starting or ending with a dot. "+" is reserved (some senders add
// "+tag" to an address; we ignore the tag when filing).
export function normalizeChatAddress(raw: string): string | null {
  const value = raw.trim().toLowerCase().replace(/@.*$/, "");
  if (!/^[a-z0-9_-]+(?:[.][a-z0-9_-]+)*$/.test(value) || value.length > 64) return null;
  return value;
}

export function normalizeEmail(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  return /^[a-z0-9._%+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(value) ? value : null;
}

// "production.lyndhurst+tag@transformchurch.app" -> "production.lyndhurst"
export function chatAddressFromRecipient(recipient: string): string | null {
  const match = /^\s*<?([^@<>\s]+)@([^@<>\s]+?)>?\s*$/.exec(recipient);
  if (!match) return null;
  return normalizeChatAddress(match[1].split("+")[0]);
}

export function suggestedChatAddress(team: string, location: string): string {
  const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return [slug(team), slug(location)].filter(Boolean).join(".");
}

export function replySubject(subject: string): string {
  const clean = subject.trim() || "Transform Church";
  return /^(re|aw|sv)\s*:/i.test(clean) ? clean : `Re: ${clean}`;
}

// Message-IDs are kept with their angle brackets, as they appear in headers.
export function messageIdsIn(value: string | null | undefined): string[] {
  return value ? value.match(/<[^<>\s]+>/g) ?? [] : [];
}

// References for a reply: the earlier chain plus the message being answered,
// newest last, capped so very long threads don't grow the header forever.
export function buildReferences(previous: string | null | undefined, replyingTo: string | null | undefined): string {
  const ids = [...messageIdsIn(previous), ...messageIdsIn(replyingTo)];
  const unique = ids.filter((id, index) => ids.indexOf(id) === index);
  return unique.slice(-20).join(" ");
}

export function newMessageId(): string {
  return `<onboarding-${randomUUID()}@${inboxDomain()}>`;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<blockquote[^>]*>/gi, "\n> ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Gmail and other mail apps hard-wrap plain text at ~76 characters, which
// splits sentences across lines ("What are the next\nsteps?"). Joins a long
// line to the next one when the next line continues the same paragraph.
export function unwrapLines(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const previous = out.at(-1);
    const continues =
      previous !== undefined &&
      previous.length >= 60 &&
      !/^\s*>/.test(previous) &&
      line.trim() !== "" &&
      !/^\s*(>|[-*•]\s|\d+[.)]\s)/.test(line);
    if (continues) out[out.length - 1] = `${previous.replace(/\s+$/, "")} ${line.trimStart()}`;
    else out.push(line);
  }
  return out.join("\n");
}

// The new part of a reply, without the quoted earlier messages, signature
// delimiter or "Sent from my iPhone". Falls back to the whole text when
// trimming would leave nothing (e.g. someone typed below the quote).
const INLINE_IMAGE_PLACEHOLDER = /^\s*\[(?:signature\s*image|image(?::[^\]]*)?|cid:[^\]]*|inline image[^\]]*)\]\s*$/i;

export function cleanReplyText(text: string, keepWhenEmpty = true): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  const cutPatterns = [
    // Gmail / Apple Mail: "On Mon, Dec 22, 2026 at 3:14 PM Jane <jane@x.com> wrote:" (may wrap onto two lines)
    /^[ \t]*On\b[^\n]{0,300}(?:\n[^\n]{0,300})?\bwrote:[ \t]*$/m,
    /^[ \t]*-{2,}\s*Original Message\s*-{2,}/im,
    /^[ \t]*-{2,}\s*Forwarded message\s*-{2,}/im,
    // Outlook: "From: ...\nSent: ..." block, optionally after a line of underscores
    /^[ \t]*_{5,}[ \t]*\n[ \t]*From:/m,
    /^[ \t]*From:[^\n]*\n[ \t]*(?:Sent|Date):[^\n]*\n/im,
    // Signature delimiter
    /^-- ?$/m,
  ];
  let cut = normalized.length;
  for (const pattern of cutPatterns) {
    const match = pattern.exec(normalized);
    if (match && match.index < cut) cut = match.index;
  }
  // Placeholders mail apps leave where an inline image (usually a
  // signature logo) was: "[signatureImage]", "[image: logo.png]", "[cid:...]".
  let lines = normalized.slice(0, cut).split("\n").filter((line) => !INLINE_IMAGE_PLACEHOLDER.test(line));
  // Drop a trailing block of ">" quoted lines.
  while (lines.length && (/^\s*>/.test(lines[lines.length - 1]) || !lines[lines.length - 1].trim())) lines.pop();
  // Drop mobile sign-offs.
  const signOff = /^\s*(sent from my (iphone|ipad|android|samsung|mobile)[^\n]*|get outlook for (ios|android)[^\n]*|sent from (mail|yahoo mail|outlook) for [^\n]*)\s*$/i;
  while (lines.length && (signOff.test(lines[lines.length - 1]) || !lines[lines.length - 1].trim())) lines.pop();
  const cleaned = lines.join("\n").trim();
  return cleaned || (keepWhenEmpty ? normalized.trim() : "");
}

export function previewOf(text: string, length = 140): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
}

export type InboundKind = "message" | "auto_reply" | "bounce";

// Out-of-office replies and delivery-failure notices are still filed, but
// they never trigger a notification or mark the chat as needing a reply.
export function classifyInbound(headers: Record<string, string>, fromAddress: string, subject: string): InboundKind {
  const header = (name: string) => (headers[name.toLowerCase()] ?? "").toLowerCase();
  const from = fromAddress.toLowerCase();
  if (/^(mailer-daemon|postmaster)@/.test(from) || header("content-type").includes("multipart/report")) return "bounce";
  if (/^(undeliverable|delivery status notification|mail delivery (failed|subsystem)|returned mail)/i.test(subject)) return "bounce";
  const autoSubmitted = header("auto-submitted");
  if (autoSubmitted && autoSubmitted !== "no") return "auto_reply";
  if (header("x-autoreply") || header("x-autorespond") || header("x-auto-response-suppress").includes("all")) return "auto_reply";
  if (/^(bulk|junk|auto_reply|list)$/.test(header("precedence"))) return "auto_reply";
  if (/^(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|autoreply)\b/i.test(subject)) return "auto_reply";
  return "message";
}

// ---------------------------------------------------------------------------
// Access

export async function isOnboardingAdmin(user: Pick<User, "role">): Promise<boolean> {
  return user.role === "admin";
}

// Chat ids a user may open. Admins: every chat.
export async function accessibleChatIds(user: Pick<User, "role" | "email">): Promise<number[] | "all"> {
  if (user.role === "admin") return "all";
  const email = user.email.trim().toLowerCase();
  const rows = await db
    .select({ chatId: onboardingChatMembersTable.chatId })
    .from(onboardingChatMembersTable)
    .where(eq(onboardingChatMembersTable.email, email));
  return [...new Set(rows.map((row) => row.chatId))];
}

export async function canOpenChat(user: Pick<User, "role" | "email">, chatId: number): Promise<boolean> {
  const ids = await accessibleChatIds(user);
  return ids === "all" || ids.includes(chatId);
}

// ---------------------------------------------------------------------------
// Inbound

export interface InboundEnvelope {
  // SMTP envelope recipient (the chat address, possibly with a +tag)
  to: string;
  // SMTP envelope sender
  from: string;
  // Where the Worker saved the untouched email in R2
  rawKey?: string;
}

export type InboundResult =
  | { status: "filed"; chatId: number; conversationId: number; messageId: number; kind: InboundKind; notified: number }
  | { status: "relayed"; conversationId: number; messageId: number; sent: boolean }
  | { status: "relay_refused"; reason: string }
  | { status: "duplicate"; conversationId: number; messageId: number }
  | { status: "unknown_address" };

function headerMap(headers: { key: string; value: string }[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const { key, value } of headers) {
    const name = key.toLowerCase();
    if (!(name in map)) map[name] = value;
  }
  return map;
}

async function findConversationForInbound(
  chat: OnboardingChat,
  contactEmail: string,
  replyIds: string[],
): Promise<OnboardingConversation | null> {
  // 1. Replying to one of our messages in this chat?
  if (replyIds.length) {
    const rows = await db
      .select({ conversation: onboardingConversationsTable })
      .from(onboardingMessagesTable)
      .innerJoin(onboardingConversationsTable, eq(onboardingMessagesTable.conversationId, onboardingConversationsTable.id))
      .where(and(inArray(onboardingMessagesTable.messageId, replyIds), eq(onboardingConversationsTable.chatId, chat.id)))
      .orderBy(desc(onboardingMessagesTable.createdAt))
      .limit(1);
    if (rows[0]) return rows[0].conversation;
  }
  // 2. Same person, same chat.
  const rows = await db
    .select()
    .from(onboardingConversationsTable)
    .where(and(eq(onboardingConversationsTable.chatId, chat.id), eq(onboardingConversationsTable.contactEmail, contactEmail)))
    .limit(1);
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Leader replies by email (2026-12-23)
//
// Each "Reply waiting" alert has a Reply-To address for that one
// conversation: <chat>+r<conversationId>-<code>@domain, where the code is an
// HMAC only the server can make. A reply sent there is posted to the chat
// and emailed to the person, exactly like a reply typed on the site -- but
// only when (1) the code is right, (2) the sender is on the chat's access
// list or is an admin, (3) Cloudflare's own Authentication-Results header
// shows the sender's domain signed it (DKIM or DMARC pass), and (4) it isn't
// an auto-reply. Otherwise nothing is sent.

const ALERT_REPLY_MARKER = "Reply above this line to answer them";

function relaySecret(): string {
  return process.env.AUTH_JWT_SECRET || process.env.WEEKLY_PULSE_RUN_SECRET || "";
}

export function relayCode(chatId: number, conversationId: number): string | null {
  const secret = relaySecret();
  if (!secret) return null;
  return createHmac("sha256", secret).update(`onboarding-relay:${chatId}:${conversationId}`).digest("hex").slice(0, 16);
}

export function relayAddress(chat: Pick<OnboardingChat, "id" | "address">, conversationId: number): string | null {
  const code = relayCode(chat.id, conversationId);
  return code ? `${chat.address}+r${conversationId}-${code}@${inboxDomain()}` : null;
}

export function parseRelayTag(recipient: string): { conversationId: number; code: string } | null {
  const match = /^\s*<?[^@<>\s+]+\+r(\d+)-([0-9a-f]{16})@/i.exec(recipient);
  return match ? { conversationId: Number(match[1]), code: match[2].toLowerCase() } : null;
}

function codesMatch(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

// Reads the Authentication-Results header Cloudflare puts at the top of every
// email it receives. headers must hold the topmost copy of each header (a
// sender can add fake ones lower down, never above Cloudflare's).
export function senderAuthenticated(headers: Record<string, string>, fromAddress: string): boolean {
  const results = (headers["authentication-results"] ?? "").replace(/\s+/g, " ").toLowerCase();
  if (!results.startsWith("mx.cloudflare.net")) return false;
  const domain = fromAddress.split("@")[1]?.toLowerCase() ?? "";
  if (!domain) return false;
  const aligned = (d: string) => d === domain || domain.endsWith(`.${d}`) || d.endsWith(`.${domain}`);
  const dmarc = /dmarc=pass header\.from=([a-z0-9.-]+)/.exec(results);
  if (dmarc && aligned(dmarc[1])) return true;
  for (const dkim of results.matchAll(/dkim=pass header\.d=([a-z0-9.-]+)/g)) {
    if (aligned(dkim[1])) return true;
  }
  return false;
}

// The leader's new text, without the quoted alert. Cut at the alert's own
// marker or heading too, in case a mail app quotes it without the usual
// "On ... wrote:" line.
export function cleanLeaderReply(text: string): string {
  let cut = text.length;
  for (const marker of [ALERT_REPLY_MARKER, "is waiting for a reply", "Reply waiting in "]) {
    const index = text.indexOf(marker);
    // From the start of that line, so "— Reply above this line —" goes whole.
    if (index >= 0) cut = Math.min(cut, text.lastIndexOf("\n", index) + 1);
  }
  const lines = cleanReplyText(text.slice(0, cut), false).split("\n");
  // Drop a leftover divider line ("-----", "_____") above the cut.
  while (lines.length && /^[\s\-_=]*$/.test(lines[lines.length - 1])) lines.pop();
  const cleaned = lines.join("\n").trim();
  // Never pass on anything that still looks like the alert.
  if (!cleaned || /transformchurch\.app\/onboarding|Questions they asked|Suggested next step/i.test(cleaned)) return "";
  return cleaned;
}

async function relayLeaderReply(input: {
  chat: OnboardingChat;
  conversationId: number;
  code: string;
  fromAddress: string;
  fromName: string;
  headers: Record<string, string>;
  kind: InboundKind;
  fullText: string;
  rawKey?: string;
}): Promise<InboundResult> {
  const { chat, conversationId, code, fromAddress, fromName, headers, kind, fullText, rawKey } = input;
  const expected = relayCode(chat.id, conversationId);
  if (!expected || !codesMatch(code, expected)) return { status: "relay_refused", reason: "bad code" };
  const conversation = (await db.select().from(onboardingConversationsTable)
    .where(and(eq(onboardingConversationsTable.id, conversationId), eq(onboardingConversationsTable.chatId, chat.id))).limit(1))[0];
  if (!conversation) return { status: "relay_refused", reason: "no such conversation" };
  if (kind !== "message") return { status: "relay_refused", reason: `ignored ${kind}` };

  const user = (await db.select().from(usersTable).where(sql`lower(${usersTable.email}) = ${fromAddress}`).limit(1))[0];
  const member = (await db.select().from(onboardingChatMembersTable)
    .where(and(eq(onboardingChatMembersTable.chatId, chat.id), eq(onboardingChatMembersTable.email, fromAddress))).limit(1))[0];
  if (!member && user?.role !== "admin") return { status: "relay_refused", reason: "sender not on this chat" };
  if (!senderAuthenticated(headers, fromAddress)) return { status: "relay_refused", reason: "sender not authenticated" };

  // A retry of the same email (same saved copy) is sent only once.
  if (rawKey) {
    const already = (await db.select({ id: onboardingMessagesTable.id }).from(onboardingMessagesTable)
      .where(and(eq(onboardingMessagesTable.rawKey, rawKey), eq(onboardingMessagesTable.direction, "out"))).limit(1))[0];
    if (already) return { status: "relayed", conversationId, messageId: already.id, sent: true };
  }

  const text = cleanLeaderReply(fullText);
  const [firstName, ...rest] = (fromName || fromAddress.split("@")[0]).split(/\s+/);
  const sender = user
    ? { id: user.id, firstName: user.firstName, lastName: user.lastName }
    : { id: null, firstName: firstName ?? "", lastName: rest.join(" ") };
  if (!text) {
    await sendEmail({
      to: fromAddress,
      subject: `Your reply to ${conversation.contactName || conversation.contactEmail} wasn't sent`,
      html: `<p>We couldn't find your message above the quoted alert, so nothing was sent to ${escapeHtml(conversation.contactName || conversation.contactEmail)}.</p>
        <p>Type your reply at the top of the email, or answer on the Onboarding page.</p>
        ${emailButton(`Open the ${chatLabel(chat)} chat`, chatLink(chat.id, conversation.id))}`,
    });
    return { status: "relay_refused", reason: "no reply text" };
  }
  const result = await sendChatMessage(chat, conversation, text, sender, rawKey);
  return { status: "relayed", conversationId, messageId: result.messageId, sent: result.sent };
}

export function isInlineImage(attachment: { disposition?: string | null; contentId?: string | null; mimeType?: string | null }): boolean {
  const image = (attachment.mimeType ?? "").toLowerCase().startsWith("image/");
  return image && (attachment.disposition === "inline" || Boolean(attachment.contentId));
}

export async function fileInboundEmail(raw: ArrayBuffer | Uint8Array | string, envelope: InboundEnvelope): Promise<InboundResult> {
  const address = chatAddressFromRecipient(envelope.to);
  const chat = address
    ? (await db.select().from(onboardingChatsTable).where(eq(onboardingChatsTable.address, address)).limit(1))[0]
    : undefined;
  if (!chat) return { status: "unknown_address" };

  const email = await PostalMime.parse(raw);
  const headers = headerMap(email.headers ?? []);
  const fromAddress = normalizeEmail(email.from?.address ?? "") ?? normalizeEmail(envelope.from) ?? envelope.from.trim().toLowerCase();
  const fromName = (email.from?.name ?? "").trim();
  const subject = (email.subject ?? "").trim();
  const messageId = messageIdsIn(email.messageId)[0] ?? null;
  const inReplyTo = email.inReplyTo ?? null;
  const references = email.references ?? null;
  const fullText = unwrapLines((email.text ?? "").trim() || htmlToText(email.html ?? ""));
  const body = cleanReplyText(fullText);
  const kind = classifyInbound(headers, fromAddress, subject);
  // Inline pictures (signature logos and the like) aren't attachments the
  // person meant to send, so they aren't listed.
  const attachments = (email.attachments ?? []).filter((attachment) => !isInlineImage(attachment)).map((attachment) => ({
    filename: attachment.filename ?? "attachment",
    size: typeof attachment.content === "string" ? attachment.content.length : attachment.content.byteLength,
  }));

  const relay = parseRelayTag(envelope.to);
  if (relay) {
    return relayLeaderReply({ chat, conversationId: relay.conversationId, code: relay.code, fromAddress, fromName, headers, kind, fullText, rawKey: envelope.rawKey });
  }

  // Cloudflare can deliver the same email twice (a retry after a timeout).
  if (messageId) {
    const existing = await db
      .select({ id: onboardingMessagesTable.id, conversationId: onboardingMessagesTable.conversationId })
      .from(onboardingMessagesTable)
      .innerJoin(onboardingConversationsTable, eq(onboardingMessagesTable.conversationId, onboardingConversationsTable.id))
      .where(and(eq(onboardingMessagesTable.messageId, messageId), eq(onboardingConversationsTable.chatId, chat.id), eq(onboardingMessagesTable.direction, "in")))
      .limit(1);
    if (existing[0]) return { status: "duplicate", conversationId: existing[0].conversationId, messageId: existing[0].id };
  }

  const replyIds = [...messageIdsIn(inReplyTo), ...messageIdsIn(references)];
  let conversation = await findConversationForInbound(chat, fromAddress, replyIds);
  const now = new Date();
  if (!conversation) {
    const inserted = await db
      .insert(onboardingConversationsTable)
      .values({ chatId: chat.id, contactEmail: fromAddress, contactName: fromName, subject, lastMessageAt: now })
      .onConflictDoNothing()
      .returning();
    conversation = inserted[0]
      ?? (await db.select().from(onboardingConversationsTable)
        .where(and(eq(onboardingConversationsTable.chatId, chat.id), eq(onboardingConversationsTable.contactEmail, fromAddress)))
        .limit(1))[0];
  }

  const [message] = await db
    .insert(onboardingMessagesTable)
    .values({
      conversationId: conversation.id,
      direction: "in",
      kind,
      fromAddress,
      toAddress: envelope.to.trim().toLowerCase(),
      subject,
      body,
      fullText,
      attachments: JSON.stringify(attachments),
      messageId,
      inReplyTo,
      references,
      rawKey: envelope.rawKey ?? null,
      createdAt: now,
    })
    .returning();

  const update: Partial<typeof onboardingConversationsTable.$inferInsert> = { lastMessageAt: now };
  if (kind === "message") {
    update.lastMessagePreview = previewOf(body || subject);
    update.needsReply = true;
    if (fromName && !conversation.contactName) update.contactName = fromName;
    if (!conversation.subject && subject) update.subject = subject;
  }
  await db.update(onboardingConversationsTable).set(update).where(eq(onboardingConversationsTable.id, conversation.id));

  const notified = kind === "message"
    ? await notifyChatMembers(chat, { ...conversation, contactName: conversation.contactName || fromName }, attachments.length)
    : 0;
  return { status: "filed", chatId: chat.id, conversationId: conversation.id, messageId: message.id, kind, notified };
}

export function chatLabel(chat: Pick<OnboardingChat, "team" | "location">): string {
  const location = chat.location.charAt(0).toUpperCase() + chat.location.slice(1);
  return `${chat.team} · ${location}`;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function chatLink(chatId: number, conversationId: number): string {
  return `${siteUrl()}/onboarding?chat=${chatId}&conversation=${conversationId}`;
}

// The "reply waiting" alert. Built separately so it can be tested.
export function buildAlertEmail(input: {
  chat: Pick<OnboardingChat, "id" | "team" | "location" | "address">;
  conversation: Pick<OnboardingConversation, "id" | "contactEmail" | "contactName">;
  waiting: string[];
  summary: WaitingSummary;
  attachmentCount: number;
  // Where a reply to the alert goes (see relayAddress); null turns that off.
  replyTo?: string | null;
}): { subject: string; html: string } {
  const { chat, conversation, waiting, summary, attachmentCount, replyTo = null } = input;
  const name = conversation.contactName || conversation.contactEmail;
  const label = chatLabel(chat);
  const link = chatLink(chat.id, conversation.id);
  const latest = waiting.at(-1) ?? "";
  const excerpt = latest.length > 600 ? `${latest.slice(0, 599)}…` : latest;
  const heading = "margin:20px 0 8px;font-size:13px;letter-spacing:0.04em;text-transform:uppercase;color:#6b7280;";
  const questions = summary.questions.length
    ? `<ul style="margin:0;padding-left:20px;">${summary.questions.map((question) => `<li style="margin:0 0 4px;">${escapeHtml(question)}</li>`).join("")}</ul>`
    : `<p style="margin:0;color:#6b7280;">No direct questions.</p>`;
  const html = `
    ${replyTo ? `<p style="margin:0 0 16px;font-size:12px;color:#9ca3af;">— ${ALERT_REPLY_MARKER} —</p>` : ""}
    <h2 style="margin:0 0 6px;">${escapeHtml(name)} is waiting for a reply</h2>
    <p style="margin:0 0 4px;">Chat: <strong>${escapeHtml(label)}</strong></p>
    <p style="margin:0 0 4px;color:#6b7280;">From ${escapeHtml(conversation.contactEmail)} to ${escapeHtml(chat.address)}@${escapeHtml(inboxDomain())}</p>
    ${waiting.length > 1 ? `<p style="margin:0;color:#6b7280;">${waiting.length} messages are waiting.</p>` : ""}
    ${replyTo ? `<p style="margin:16px 0 0;padding:12px 16px;background:#f3f4f6;border-radius:10px;"><strong>Just reply to this email to answer ${escapeHtml(name)}.</strong> Your reply is sent to them from ${escapeHtml(chat.address)}@${escapeHtml(inboxDomain())} and saved in the chat. Or open the chat:</p>` : ""}
    ${emailButton(`Open the ${label} chat`, link)}
    <p style="${heading}">Questions they asked</p>
    ${questions}
    <p style="${heading}">Suggested next step</p>
    <p style="margin:0;">${escapeHtml(summary.nextStep)}</p>
    <p style="${heading}">${waiting.length > 1 ? "Their latest message" : "Their message"}</p>
    <div style="margin:0;padding:12px 16px;background:#f3f4f6;border-radius:10px;white-space:pre-wrap;">${escapeHtml(excerpt)}</div>
    ${attachmentCount ? `<p style="margin:8px 0 0;color:#6b7280;">Includes ${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}.</p>` : ""}
    <p style="margin:20px 0 0;font-size:13px;color:#6b7280;">
      ${summary.source === "ai" ? "The questions and next step were summarized automatically. Read the full message before replying." : "Questions were pulled from the message automatically."}
      ${replyTo ? "Replies to this email and replies on the Onboarding page are both sent from" : "Reply on the Onboarding page so the answer comes from"} ${escapeHtml(chat.address)}@${escapeHtml(inboxDomain())}:
      <a href="${escapeHtml(link)}" style="color:#0a0a0a;">${escapeHtml(link)}</a>
    </p>
  `;
  return { subject: `Reply waiting in ${label}: ${name}`, html };
}

// The person's messages since the team last replied (oldest first).
async function waitingMessages(conversationId: number): Promise<string[]> {
  const rows = await db
    .select({ direction: onboardingMessagesTable.direction, kind: onboardingMessagesTable.kind, body: onboardingMessagesTable.body, subject: onboardingMessagesTable.subject, sendStatus: onboardingMessagesTable.sendStatus })
    .from(onboardingMessagesTable)
    .where(eq(onboardingMessagesTable.conversationId, conversationId))
    .orderBy(asc(onboardingMessagesTable.createdAt), asc(onboardingMessagesTable.id));
  const waiting: string[] = [];
  for (const row of rows) {
    if (row.direction === "out" && row.sendStatus === "sent") waiting.length = 0;
    else if (row.direction === "in" && row.kind === "message") waiting.push(row.body || row.subject);
  }
  return waiting.slice(-10);
}

// Emails everyone with access to the chat who has alerts on. Each person
// gets their own email. Returns how many were sent.
async function notifyChatMembers(
  chat: OnboardingChat,
  conversation: Pick<OnboardingConversation, "id" | "contactEmail" | "contactName">,
  attachmentCount: number,
): Promise<number> {
  const members = await db
    .select()
    .from(onboardingChatMembersTable)
    .where(and(eq(onboardingChatMembersTable.chatId, chat.id), eq(onboardingChatMembersTable.notify, true)));
  if (!members.length) return 0;
  const waiting = await waitingMessages(conversation.id);
  const summary = await summarizeWaiting({ chatLabel: chatLabel(chat), contactName: conversation.contactName || conversation.contactEmail, messages: waiting });
  const replyTo = relayAddress(chat, conversation.id);
  const { subject, html } = buildAlertEmail({ chat, conversation, waiting, summary, attachmentCount, replyTo });
  let sent = 0;
  for (const member of members) {
    const result = await sendEmail({ to: member.email, subject, html, ...(replyTo ? { replyTo } : {}) });
    if (result.sent) sent += 1;
  }
  return sent;
}

// ---------------------------------------------------------------------------
// Outbound

export function chatFromHeader(chat: Pick<OnboardingChat, "address" | "senderName" | "team">): string {
  const name = (chat.senderName || `Transform Church ${chat.team}`).replace(/[^A-Za-z0-9 .'&!_-]+/g, " ").replace(/\s+/g, " ").trim();
  return `${name} <${chat.address}@${inboxDomain()}>`;
}

// A staff reply as the person receives it: a plain, personal-looking email
// (no logo, banner, buttons or links) signed by the person who wrote it.
export function personalReply(input: {
  text: string;
  senderName: string;
  chat: Pick<OnboardingChat, "team" | "location">;
}): { html: string; text: string } {
  const { text, senderName, chat } = input;
  const location = chat.location.charAt(0).toUpperCase() + chat.location.slice(1);
  const team = `${chat.team} Team, Transform Church ${location}`;
  const name = senderName.trim() || `Transform Church ${chat.team}`;
  const paragraphs = text
    .split(/\n{2,}/)
    .map((paragraph) => `<p style="margin:0 0 14px;">${escapeHtml(paragraph).replace(/\n/g, "<br>")}</p>`)
    .join("");
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
<body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#111827;">
<div style="max-width:600px;">
${paragraphs}
<p style="margin:20px 0 0;">${escapeHtml(name)}<br><span style="color:#4b5563;">${escapeHtml(team)}</span></p>
</div>
</body></html>`;
  const plain = `${text}

${name}
${team}`;
  return { html, text: plain };
}

export interface SendResult {
  messageId: number;
  sent: boolean;
  error?: string;
}

// Sends a staff reply (or the first message of a new conversation) and
// records it. The message is stored even when sending fails, marked failed,
// so the chat shows what didn't go out.
export async function sendChatMessage(
  chat: OnboardingChat,
  conversation: OnboardingConversation,
  text: string,
  // id is null for someone on the chat's list who has no site account yet.
  sender: { id: string | null; firstName: string; lastName: string },
  // For a reply that came in by email: where that email is saved.
  rawKey?: string,
): Promise<SendResult> {
  const history = await db
    .select({
      direction: onboardingMessagesTable.direction,
      kind: onboardingMessagesTable.kind,
      subject: onboardingMessagesTable.subject,
      messageId: onboardingMessagesTable.messageId,
      references: onboardingMessagesTable.references,
    })
    .from(onboardingMessagesTable)
    .where(eq(onboardingMessagesTable.conversationId, conversation.id))
    .orderBy(asc(onboardingMessagesTable.createdAt), asc(onboardingMessagesTable.id));
  const lastAny = history.at(-1);
  const lastInbound = [...history].reverse().find((message) => message.direction === "in" && message.kind === "message");

  // Answer the person's newest real email, and list every email of the
  // conversation in References, so their mail app keeps one thread even
  // when they started a fresh email partway through.
  const replyingTo = lastInbound?.messageId ?? lastAny?.messageId ?? null;
  const chain = history.map((message) => `${message.references ?? ""} ${message.messageId ?? ""}`).join(" ");
  const references = buildReferences(chain, replyingTo);
  const messageId = newMessageId();
  const subject = lastAny ? replySubject(conversation.subject || lastAny.subject) : (conversation.subject.trim() || "Transform Church");
  const reply = personalReply({ text, senderName: [sender.firstName, sender.lastName].filter(Boolean).join(" "), chat });
  const from = chatFromHeader(chat);
  const headers: Record<string, string> = { "Message-ID": messageId };
  if (replyingTo) headers["In-Reply-To"] = replyingTo;
  if (references) headers.References = references;

  const result = await sendEmail({
    to: conversation.contactEmail,
    from,
    subject,
    html: reply.html,
    text: reply.text,
    branded: false,
    headers,
  });

  const now = new Date();
  const [message] = await db
    .insert(onboardingMessagesTable)
    .values({
      conversationId: conversation.id,
      direction: "out",
      kind: "message",
      fromAddress: `${chat.address}@${inboxDomain()}`,
      toAddress: conversation.contactEmail,
      subject,
      body: text,
      fullText: text,
      messageId,
      inReplyTo: replyingTo,
      references: references || null,
      sentByUserId: sender.id,
      rawKey: rawKey ?? null,
      sendStatus: result.sent ? "sent" : "failed",
      sendError: result.sent ? null : result.error ?? "Sending failed.",
      createdAt: now,
    })
    .returning();
  if (result.sent) {
    await db
      .update(onboardingConversationsTable)
      .set({ lastMessageAt: now, lastMessagePreview: previewOf(text), needsReply: false, ...(conversation.subject ? {} : { subject }) })
      .where(eq(onboardingConversationsTable.id, conversation.id));
  }
  return { messageId: message.id, sent: result.sent, error: result.sent ? undefined : result.error };
}

// ---------------------------------------------------------------------------
// Reads used by the routes

export async function listMessages(conversationId: number) {
  const rows = await db
    .select({
      message: onboardingMessagesTable,
      senderFirstName: usersTable.firstName,
      senderLastName: usersTable.lastName,
    })
    .from(onboardingMessagesTable)
    .leftJoin(usersTable, eq(onboardingMessagesTable.sentByUserId, usersTable.id))
    .where(eq(onboardingMessagesTable.conversationId, conversationId))
    .orderBy(asc(onboardingMessagesTable.createdAt), asc(onboardingMessagesTable.id));
  return rows.map(({ message, senderFirstName, senderLastName }) => {
    let attachments: { filename: string; size: number }[] = [];
    try { attachments = JSON.parse(message.attachments); } catch { attachments = []; }
    return {
      id: message.id,
      direction: message.direction,
      kind: message.kind,
      fromAddress: message.fromAddress,
      toAddress: message.toAddress,
      subject: message.subject,
      body: message.body,
      fullText: message.fullText,
      // Only worth offering "Show full email" when trimming removed something.
      trimmed: message.direction === "in" && message.fullText.trim() !== message.body.trim(),
      attachments,
      sentBy: message.direction === "out" ? [senderFirstName, senderLastName].filter(Boolean).join(" ") : null,
      // A leader's reply that came in by email (see relayLeaderReply).
      viaEmail: message.direction === "out" && Boolean(message.rawKey),
      sendStatus: message.sendStatus,
      sendError: message.sendError,
      createdAt: message.createdAt,
    };
  });
}
