// Onboarding chats: one email address per team per campus, shown as chats.
// See lib/onboardingInbox.ts for how email is filed and sent.
//
// Access: admins see and manage every chat. Anyone else sees only the chats
// an admin added their email address to.
import { Router, type IRouter, type Request, type Response } from "express";
import { and, desc, eq, inArray } from "drizzle-orm";
import {
  db,
  onboardingChatMembersTable,
  onboardingChatsTable,
  onboardingConversationsTable,
  type OnboardingChat,
  type User,
} from "@workspace/db";
import { getAuth } from "../middlewares/auth";
import { getDbUser } from "../middlewares/requireAuth";
import { isAuthorizedWorkerCall } from "../lib/scheduledJobs";
import { listUsersForAccessPicker } from "../lib/toolAccess";
import {
  accessibleChatIds,
  canOpenChat,
  chatAddressFromRecipient,
  fileInboundEmail,
  inboxDomain,
  listMessages,
  normalizeChatAddress,
  normalizeEmail,
  sendChatMessage,
} from "../lib/onboardingInbox";

const router: IRouter = Router();

const MAX_MESSAGE_LENGTH = 20_000;

async function currentUser(req: Request, res: Response): Promise<User | null> {
  const auth = getAuth(req);
  if (!auth?.userId) {
    res.status(401).json({ error: "Unauthorized" });
    return null;
  }
  const user = await getDbUser(auth.userId);
  if (!user) {
    res.status(403).json({ error: "Forbidden" });
    return null;
  }
  return user;
}

function idParam(value: unknown): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// ---------------------------------------------------------------------------
// Incoming email, from the Worker's email() handler (src/worker.ts). The body
// is the raw email; the envelope comes in headers. Authenticated with the
// same internal secret as the Worker's other calls.
router.post("/inbound", async (req, res) => {
  if (!isAuthorizedWorkerCall(req)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const to = req.header("x-envelope-to") ?? "";
  const from = req.header("x-envelope-from") ?? "";
  const rawKey = req.header("x-raw-key") ?? undefined;
  const raw = Buffer.isBuffer(req.body) ? req.body : null;
  if (!to || !raw?.length) {
    res.status(400).json({ error: "Missing email or recipient." });
    return;
  }
  try {
    const result = await fileInboundEmail(raw, { to, from, rawKey });
    if (result.status === "unknown_address") {
      req.log.info({ to: chatAddressFromRecipient(to) }, "onboarding email for an address with no chat");
      res.status(404).json(result);
      return;
    }
    req.log.info({ ...result }, "onboarding email filed");
    res.json(result);
  } catch (err) {
    req.log.error({ err }, "onboarding email could not be filed");
    res.status(500).json({ error: "Could not file the email." });
  }
});

// ---------------------------------------------------------------------------
// Signed-in users

// GET /api/onboarding/access -- whether to show the Onboarding tab.
router.get("/access", async (req, res) => {
  const user = await currentUser(req, res);
  if (!user) return;
  const ids = await accessibleChatIds(user);
  res.json({ allowed: ids === "all" || ids.length > 0, isAdmin: user.role === "admin", domain: inboxDomain() });
});

// GET /api/onboarding/chats -- the chats this user can open, with counts.
// Admins also get each chat's access list.
router.get("/chats", async (req, res) => {
  const user = await currentUser(req, res);
  if (!user) return;
  try {
    const ids = await accessibleChatIds(user);
    if (ids !== "all" && !ids.length) {
      res.json({ chats: [], domain: inboxDomain(), isAdmin: false });
      return;
    }
    const chats = ids === "all"
      ? await db.select().from(onboardingChatsTable).orderBy(onboardingChatsTable.location, onboardingChatsTable.team)
      : await db.select().from(onboardingChatsTable).where(inArray(onboardingChatsTable.id, ids)).orderBy(onboardingChatsTable.location, onboardingChatsTable.team);
    const chatIds = chats.map((chat) => chat.id);
    const members = chatIds.length
      ? await db.select().from(onboardingChatMembersTable).where(inArray(onboardingChatMembersTable.chatId, chatIds))
      : [];
    const conversations = chatIds.length
      ? await db
        .select({ chatId: onboardingConversationsTable.chatId, needsReply: onboardingConversationsTable.needsReply })
        .from(onboardingConversationsTable)
        .where(inArray(onboardingConversationsTable.chatId, chatIds))
      : [];
    const myEmail = user.email.trim().toLowerCase();
    res.json({
      domain: inboxDomain(),
      isAdmin: user.role === "admin",
      // Admins: site users, to pick who gets access.
      users: user.role === "admin"
        ? (await listUsersForAccessPicker()).map(({ firstName, lastName, email }) => ({ name: `${firstName} ${lastName}`.trim(), email: email.toLowerCase() }))
        : undefined,
      chats: chats.map((chat) => {
        const chatMembers = members.filter((member) => member.chatId === chat.id);
        const chatConversations = conversations.filter((conversation) => conversation.chatId === chat.id);
        const me = chatMembers.find((member) => member.email === myEmail);
        return {
          ...chat,
          email: `${chat.address}@${inboxDomain()}`,
          conversationCount: chatConversations.length,
          needsReplyCount: chatConversations.filter((conversation) => conversation.needsReply).length,
          // null when the user isn't on the access list (admins viewing a chat).
          myNotify: me ? me.notify : null,
          members: user.role === "admin" ? chatMembers.map(({ email, notify }) => ({ email, notify })) : undefined,
        };
      }),
    });
  } catch (err) {
    req.log.error({ err }, "onboarding chats load failed");
    res.status(500).json({ error: "Could not load the chats." });
  }
});

async function loadChatFor(req: Request, res: Response, user: User): Promise<OnboardingChat | null> {
  const chatId = idParam(req.params.chatId);
  if (!chatId) {
    res.status(404).json({ error: "Chat not found." });
    return null;
  }
  const chat = (await db.select().from(onboardingChatsTable).where(eq(onboardingChatsTable.id, chatId)).limit(1))[0];
  if (!chat || !(await canOpenChat(user, chat.id))) {
    res.status(404).json({ error: "Chat not found." });
    return null;
  }
  return chat;
}

// GET /api/onboarding/chats/:chatId/conversations
router.get("/chats/:chatId/conversations", async (req, res) => {
  const user = await currentUser(req, res);
  if (!user) return;
  const chat = await loadChatFor(req, res, user);
  if (!chat) return;
  const conversations = await db
    .select()
    .from(onboardingConversationsTable)
    .where(eq(onboardingConversationsTable.chatId, chat.id))
    .orderBy(desc(onboardingConversationsTable.lastMessageAt));
  res.json({ conversations });
});

// POST /api/onboarding/chats/:chatId/conversations -- start a conversation
// by emailing someone. If that person already has one in this chat, the
// message goes into it.
router.post("/chats/:chatId/conversations", async (req, res) => {
  const user = await currentUser(req, res);
  if (!user) return;
  const chat = await loadChatFor(req, res, user);
  if (!chat) return;
  const email = normalizeEmail(String(req.body?.email ?? ""));
  const name = String(req.body?.name ?? "").trim().slice(0, 200);
  const subject = String(req.body?.subject ?? "").trim().slice(0, 300);
  const body = String(req.body?.body ?? "").trim();
  if (!email) {
    res.status(400).json({ error: "Enter a valid email address." });
    return;
  }
  if (!subject || !body) {
    res.status(400).json({ error: "Add a subject and a message." });
    return;
  }
  if (body.length > MAX_MESSAGE_LENGTH) {
    res.status(400).json({ error: "That message is too long." });
    return;
  }
  try {
    let conversation = (await db
      .select()
      .from(onboardingConversationsTable)
      .where(and(eq(onboardingConversationsTable.chatId, chat.id), eq(onboardingConversationsTable.contactEmail, email)))
      .limit(1))[0];
    if (!conversation) {
      [conversation] = await db
        .insert(onboardingConversationsTable)
        .values({ chatId: chat.id, contactEmail: email, contactName: name, subject, lastMessageAt: new Date() })
        .returning();
    }
    const result = await sendChatMessage(chat, conversation, body, user);
    res.status(result.sent ? 201 : 502).json({ conversationId: conversation.id, ...result });
  } catch (err) {
    req.log.error({ err }, "onboarding new conversation failed");
    res.status(500).json({ error: "Could not start the conversation." });
  }
});

async function loadConversationFor(req: Request, res: Response, user: User) {
  const conversationId = idParam(req.params.conversationId);
  const conversation = conversationId
    ? (await db.select().from(onboardingConversationsTable).where(eq(onboardingConversationsTable.id, conversationId)).limit(1))[0]
    : undefined;
  if (!conversation || !(await canOpenChat(user, conversation.chatId))) {
    res.status(404).json({ error: "Conversation not found." });
    return null;
  }
  const chat = (await db.select().from(onboardingChatsTable).where(eq(onboardingChatsTable.id, conversation.chatId)).limit(1))[0];
  return { conversation, chat };
}

// GET /api/onboarding/conversations/:conversationId/messages
router.get("/conversations/:conversationId/messages", async (req, res) => {
  const user = await currentUser(req, res);
  if (!user) return;
  const loaded = await loadConversationFor(req, res, user);
  if (!loaded) return;
  res.json({ conversation: loaded.conversation, messages: await listMessages(loaded.conversation.id) });
});

// POST /api/onboarding/conversations/:conversationId/messages -- reply.
router.post("/conversations/:conversationId/messages", async (req, res) => {
  const user = await currentUser(req, res);
  if (!user) return;
  const loaded = await loadConversationFor(req, res, user);
  if (!loaded) return;
  const body = String(req.body?.body ?? "").trim();
  if (!body) {
    res.status(400).json({ error: "Type a message first." });
    return;
  }
  if (body.length > MAX_MESSAGE_LENGTH) {
    res.status(400).json({ error: "That message is too long." });
    return;
  }
  try {
    const result = await sendChatMessage(loaded.chat, loaded.conversation, body, user);
    res.status(result.sent ? 201 : 502).json(result);
  } catch (err) {
    req.log.error({ err }, "onboarding reply failed");
    res.status(500).json({ error: "Could not send the reply." });
  }
});

// POST /api/onboarding/conversations/:conversationId/done -- clear "needs
// reply" without answering (e.g. a "thanks!" that needs no response).
router.post("/conversations/:conversationId/done", async (req, res) => {
  const user = await currentUser(req, res);
  if (!user) return;
  const loaded = await loadConversationFor(req, res, user);
  if (!loaded) return;
  await db.update(onboardingConversationsTable).set({ needsReply: false }).where(eq(onboardingConversationsTable.id, loaded.conversation.id));
  res.json({ ok: true });
});

// PUT /api/onboarding/chats/:chatId/notify -- turn my own notifications for
// a chat on or off (only for people on its access list).
router.put("/chats/:chatId/notify", async (req, res) => {
  const user = await currentUser(req, res);
  if (!user) return;
  const chat = await loadChatFor(req, res, user);
  if (!chat) return;
  const notify = req.body?.notify === true;
  const updated = await db
    .update(onboardingChatMembersTable)
    .set({ notify })
    .where(and(eq(onboardingChatMembersTable.chatId, chat.id), eq(onboardingChatMembersTable.email, user.email.trim().toLowerCase())))
    .returning();
  if (!updated.length) {
    res.status(400).json({ error: "You aren't on this chat's access list." });
    return;
  }
  res.json({ notify });
});

// ---------------------------------------------------------------------------
// Admin: create, edit and delete chats

interface ChatInput {
  location: string;
  team: string;
  address: string;
  senderName: string;
  members: { email: string; notify: boolean }[];
}

function parseChatInput(body: unknown): ChatInput | string {
  const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const location = String(input.location ?? "").trim().toLowerCase();
  const team = String(input.team ?? "").trim().slice(0, 80);
  const address = normalizeChatAddress(String(input.address ?? ""));
  const senderName = String(input.senderName ?? "").trim().slice(0, 100);
  if (!/^[a-z][a-z0-9 -]{0,40}$/.test(location)) return "Pick a location.";
  if (!team) return "Enter a team name.";
  if (!address) return "Enter an address using letters, numbers, dots or dashes, like production.lyndhurst.";
  const rawMembers = Array.isArray(input.members) ? input.members : [];
  const members: ChatInput["members"] = [];
  for (const raw of rawMembers) {
    const entry = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const email = normalizeEmail(String(entry.email ?? ""));
    if (!email) return `"${String(entry.email ?? "")}" isn't a valid email address.`;
    if (!members.some((member) => member.email === email)) members.push({ email, notify: entry.notify !== false });
  }
  return { location, team, address, senderName, members };
}

async function requireAdminUser(req: Request, res: Response): Promise<User | null> {
  const user = await currentUser(req, res);
  if (!user) return null;
  if (user.role !== "admin") {
    res.status(403).json({ error: "Forbidden" });
    return null;
  }
  return user;
}

async function saveMembers(chatId: number, members: ChatInput["members"]) {
  await db.delete(onboardingChatMembersTable).where(eq(onboardingChatMembersTable.chatId, chatId));
  if (members.length) await db.insert(onboardingChatMembersTable).values(members.map((member) => ({ chatId, ...member })));
}

function isUniqueViolation(err: unknown): boolean {
  const code = (err as { code?: unknown; cause?: { code?: unknown } })?.code ?? (err as { cause?: { code?: unknown } })?.cause?.code;
  return code === "23505";
}

router.post("/chats", async (req, res) => {
  const user = await requireAdminUser(req, res);
  if (!user) return;
  const input = parseChatInput(req.body);
  if (typeof input === "string") {
    res.status(400).json({ error: input });
    return;
  }
  try {
    const [chat] = await db
      .insert(onboardingChatsTable)
      .values({ location: input.location, team: input.team, address: input.address, senderName: input.senderName })
      .returning();
    await saveMembers(chat.id, input.members);
    req.log.info({ chatId: chat.id, address: chat.address, by: user.id }, "onboarding chat created");
    res.status(201).json({ chat });
  } catch (err) {
    if (isUniqueViolation(err)) {
      res.status(409).json({ error: `${input.address}@${inboxDomain()} is already used by another chat.` });
      return;
    }
    req.log.error({ err }, "onboarding chat create failed");
    res.status(500).json({ error: "Could not create the chat." });
  }
});

router.put("/chats/:chatId", async (req, res) => {
  const user = await requireAdminUser(req, res);
  if (!user) return;
  const chatId = idParam(req.params.chatId);
  const input = parseChatInput(req.body);
  if (typeof input === "string") {
    res.status(400).json({ error: input });
    return;
  }
  if (!chatId) {
    res.status(404).json({ error: "Chat not found." });
    return;
  }
  try {
    const updated = await db
      .update(onboardingChatsTable)
      .set({ location: input.location, team: input.team, address: input.address, senderName: input.senderName })
      .where(eq(onboardingChatsTable.id, chatId))
      .returning();
    if (!updated.length) {
      res.status(404).json({ error: "Chat not found." });
      return;
    }
    await saveMembers(chatId, input.members);
    req.log.info({ chatId, address: input.address, by: user.id }, "onboarding chat updated");
    res.json({ chat: updated[0] });
  } catch (err) {
    if (isUniqueViolation(err)) {
      res.status(409).json({ error: `${input.address}@${inboxDomain()} is already used by another chat.` });
      return;
    }
    req.log.error({ err }, "onboarding chat update failed");
    res.status(500).json({ error: "Could not save the chat." });
  }
});

router.delete("/chats/:chatId", async (req, res) => {
  const user = await requireAdminUser(req, res);
  if (!user) return;
  const chatId = idParam(req.params.chatId);
  if (!chatId) {
    res.status(404).json({ error: "Chat not found." });
    return;
  }
  const deleted = await db.delete(onboardingChatsTable).where(eq(onboardingChatsTable.id, chatId)).returning();
  if (!deleted.length) {
    res.status(404).json({ error: "Chat not found." });
    return;
  }
  req.log.info({ chatId, address: deleted[0].address, by: user.id }, "onboarding chat deleted");
  res.json({ ok: true });
});

export default router;
