// Onboarding chats: each team at each campus has its own email address
// (e.g. production.lyndhurst@transformchurch.app). Email sent there shows up
// here as a chat; replies typed here go out as email from that address.
// Backend: artifacts/api-server/src/routes/onboarding.ts.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, ArrowLeft, Bell, BellOff, Check, Copy, Inbox, Loader2, Mail, Paperclip, Pencil, Plus, Send, Settings2, Trash2, X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { api } from "@/lib/toolApi";
import { cn } from "@/lib/utils";

type Member = { email: string; notify: boolean };
type Chat = {
  id: number;
  location: string;
  team: string;
  address: string;
  senderName: string;
  email: string;
  conversationCount: number;
  needsReplyCount: number;
  myNotify: boolean | null;
  members?: Member[];
};
type Conversation = {
  id: number;
  chatId: number;
  contactEmail: string;
  contactName: string;
  subject: string;
  lastMessageAt: string;
  lastMessagePreview: string;
  needsReply: boolean;
};
type Message = {
  id: number;
  direction: "in" | "out";
  kind: "message" | "auto_reply" | "bounce";
  fromAddress: string;
  subject: string;
  body: string;
  fullText: string;
  trimmed: boolean;
  attachments: { filename: string; size: number }[];
  sentBy: string | null;
  viaEmail?: boolean;
  sendStatus: "sent" | "failed" | null;
  sendError: string | null;
  createdAt: string;
};
type ChatsResponse = { chats: Chat[]; domain: string; isAdmin: boolean; users?: { name: string; email: string }[] };

const LOCATIONS = [
  { value: "rutherford", label: "Rutherford" },
  { value: "lyndhurst", label: "Lyndhurst" },
];
const TEAM_SUGGESTIONS = ["Kids", "Youth", "Production"];
const POLL_MS = 15_000;

function locationLabel(value: string) {
  return LOCATIONS.find((location) => location.value === value)?.label ?? value.charAt(0).toUpperCase() + value.slice(1);
}

function slug(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function formatTime(iso: string) {
  const date = new Date(iso);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" }) + (date.getFullYear() !== now.getFullYear() ? `, ${date.getFullYear()}` : "");
}

function formatFullTime(iso: string) {
  return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function readUrlSelection() {
  const params = new URLSearchParams(window.location.search);
  const chat = Number(params.get("chat"));
  const conversation = Number(params.get("conversation"));
  return { chat: Number.isInteger(chat) && chat > 0 ? chat : null, conversation: Number.isInteger(conversation) && conversation > 0 ? conversation : null };
}

function writeUrlSelection(chat: number | null, conversation: number | null) {
  const params = new URLSearchParams(window.location.search);
  if (chat) params.set("chat", String(chat)); else params.delete("chat");
  if (conversation) params.set("conversation", String(conversation)); else params.delete("conversation");
  const query = params.toString();
  window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
}

export default function Onboarding() {
  const { toast } = useToast();
  const initial = useRef(readUrlSelection());
  const [data, setData] = useState<ChatsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chatId, setChatId] = useState<number | null>(initial.current.chat);
  const [conversationId, setConversationId] = useState<number | null>(initial.current.conversation);
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [newConversationOpen, setNewConversationOpen] = useState(false);

  const loadChats = useCallback(async () => {
    try {
      const response = await api("/api/onboarding/chats");
      setData(await response.json() as ChatsResponse);
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "Could not load the chats.");
    }
  }, []);

  const loadConversations = useCallback(async (id: number) => {
    try {
      const response = await api(`/api/onboarding/chats/${id}/conversations`);
      setConversations((await response.json() as { conversations: Conversation[] }).conversations);
    } catch {
      setConversations((current) => current ?? []);
    }
  }, []);

  const loadMessages = useCallback(async (id: number) => {
    try {
      const response = await api(`/api/onboarding/conversations/${id}/messages`);
      const result = await response.json() as { messages: Message[]; conversation: Conversation };
      setMessages(result.messages);
      setConversations((current) => current?.map((conversation) => conversation.id === id ? result.conversation : conversation) ?? current);
    } catch {
      setMessages((current) => current ?? []);
    }
  }, []);

  useEffect(() => { void loadChats(); }, [loadChats]);

  // Pick the first chat on wide screens once chats arrive.
  useEffect(() => {
    if (!data || chatId) return;
    if (data.chats.length && window.matchMedia("(min-width: 1024px)").matches) setChatId(data.chats[0].id);
  }, [data, chatId]);

  useEffect(() => {
    setConversations(null);
    if (chatId) void loadConversations(chatId);
  }, [chatId, loadConversations]);

  useEffect(() => {
    setMessages(null);
    if (conversationId) void loadMessages(conversationId);
  }, [conversationId, loadMessages]);

  useEffect(() => { writeUrlSelection(chatId, conversationId); }, [chatId, conversationId]);

  // Keep it feeling like a chat: refresh while the page is open.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void loadChats();
      if (chatId) void loadConversations(chatId);
      if (conversationId) void loadMessages(conversationId);
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [chatId, conversationId, loadChats, loadConversations, loadMessages]);

  const chat = data?.chats.find((entry) => entry.id === chatId) ?? null;
  const conversation = conversations?.find((entry) => entry.id === conversationId) ?? null;

  const grouped = useMemo(() => {
    const groups = new Map<string, Chat[]>();
    for (const location of LOCATIONS) groups.set(location.value, []);
    for (const entry of data?.chats ?? []) {
      if (!groups.has(entry.location)) groups.set(entry.location, []);
      groups.get(entry.location)!.push(entry);
    }
    return [...groups.entries()].filter(([, chats]) => chats.length > 0);
  }, [data]);

  const selectChat = (id: number) => {
    setChatId(id);
    setConversationId(null);
  };

  const afterSend = async () => {
    if (chatId) await loadConversations(chatId);
    if (conversationId) await loadMessages(conversationId);
    void loadChats();
  };

  if (loadError && !data) {
    return <div className="p-6 text-sm text-destructive">{loadError}</div>;
  }
  if (!data) {
    return <div className="flex items-center gap-2 p-6 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading chats…</div>;
  }

  return (
    <div className="flex h-[calc(100dvh-6rem)] min-h-[28rem] flex-col gap-4 md:h-[calc(100dvh-4rem)]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight">Onboarding</h1>
          <p className="text-sm text-muted-foreground">Email sent to a team's address shows up here. Your replies go out as email from that address.</p>
        </div>
        {data.isAdmin && (
          <Button variant="outline" onClick={() => setManageOpen(true)} data-testid="onboarding-manage">
            <Settings2 className="mr-2 h-4 w-4" /> Manage chats
          </Button>
        )}
      </div>

      {data.chats.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center rounded-lg border border-dashed p-8 text-center">
          <Inbox className="mb-3 h-10 w-10 text-muted-foreground" />
          <p className="font-semibold">No chats yet</p>
          <p className="mt-1 max-w-sm text-sm text-muted-foreground">
            {data.isAdmin ? "Add a chat for each team at each location, then choose who can see it." : "You haven't been added to any onboarding chats."}
          </p>
          {data.isAdmin && <Button className="mt-4" onClick={() => setManageOpen(true)}><Plus className="mr-2 h-4 w-4" /> Add a chat</Button>}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden rounded-lg border bg-card">
          {/* Chats by location */}
          <aside className={cn("w-full shrink-0 flex-col border-r lg:flex lg:w-60", chatId ? "hidden" : "flex")}>
            <div className="scrollbar-native min-h-0 flex-1 overflow-y-auto p-3">
              {grouped.map(([location, chats]) => (
                <div key={location} className="mb-5 last:mb-0">
                  <div className="mb-1.5 px-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">{locationLabel(location)}</div>
                  {chats.map((entry) => (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => selectChat(entry.id)}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2 py-2.5 text-left text-sm transition-colors",
                        entry.id === chatId ? "bg-primary text-primary-foreground" : "hover:bg-accent",
                      )}
                      data-testid={`onboarding-chat-${entry.address}`}
                    >
                      <span className="truncate font-medium">{entry.team}</span>
                      {entry.needsReplyCount > 0 && (
                        <span className={cn("rounded-full px-2 py-0.5 text-xs font-bold", entry.id === chatId ? "bg-primary-foreground text-primary" : "bg-primary text-primary-foreground")}>
                          {entry.needsReplyCount}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </aside>

          {/* Conversations in the chat */}
          {chat && (
            <section className={cn("w-full shrink-0 flex-col border-r md:w-72 lg:flex", conversationId ? "hidden md:flex" : "flex")}>
              <ChatHeader chat={chat} onBack={() => setChatId(null)} onNotifyChange={loadChats} onNew={() => setNewConversationOpen(true)} />
              <div className="scrollbar-native min-h-0 flex-1 overflow-y-auto">
                {conversations === null ? (
                  <div className="flex items-center gap-2 p-4 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
                ) : conversations.length === 0 ? (
                  <div className="p-4 text-sm text-muted-foreground">
                    No messages yet. When someone emails <span className="font-medium text-foreground">{chat.email}</span>, it will show up here.
                  </div>
                ) : conversations.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => setConversationId(entry.id)}
                    className={cn("block w-full border-b px-4 py-3 text-left transition-colors", entry.id === conversationId ? "bg-accent" : "hover:bg-accent/60")}
                    data-testid={`onboarding-conversation-${entry.id}`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className={cn("truncate text-sm", entry.needsReply ? "font-bold" : "font-medium")}>{entry.contactName || entry.contactEmail}</span>
                      <span className="shrink-0 text-xs text-muted-foreground">{formatTime(entry.lastMessageAt)}</span>
                    </div>
                    <div className="mt-0.5 flex items-center gap-2">
                      {entry.needsReply && <span className="h-2 w-2 shrink-0 rounded-full bg-primary" aria-label="Needs a reply" />}
                      <span className="line-clamp-2 text-xs text-muted-foreground">{entry.lastMessagePreview || entry.subject}</span>
                    </div>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* The thread */}
          {chat && conversationId ? (
            <Thread
              key={conversationId}
              chat={chat}
              conversation={conversation}
              messages={messages}
              onBack={() => setConversationId(null)}
              onSent={afterSend}
              onToast={toast}
            />
          ) : chat ? (
            <div className="hidden flex-1 items-center justify-center p-8 text-center text-sm text-muted-foreground md:flex">
              <div>
                <Mail className="mx-auto mb-3 h-8 w-8" />
                Pick a conversation, or start one with the <Plus className="inline h-4 w-4 align-text-bottom" /> button.
              </div>
            </div>
          ) : (
            <div className="hidden flex-1 items-center justify-center p-8 text-sm text-muted-foreground lg:flex">Pick a chat.</div>
          )}
        </div>
      )}

      {data.isAdmin && (
        <ManageChatsDialog open={manageOpen} onOpenChange={setManageOpen} data={data} onSaved={loadChats} />
      )}
      {chat && (
        <NewConversationDialog
          open={newConversationOpen}
          onOpenChange={setNewConversationOpen}
          chat={chat}
          onStarted={async (id) => {
            await loadConversations(chat.id);
            setConversationId(id);
            void loadChats();
          }}
        />
      )}
    </div>
  );
}

function ChatHeader({ chat, onBack, onNotifyChange, onNew }: { chat: Chat; onBack: () => void; onNotifyChange: () => Promise<void>; onNew: () => void }) {
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const toggleNotify = async (notify: boolean) => {
    setSaving(true);
    try {
      await api(`/api/onboarding/chats/${chat.id}/notify`, { method: "PUT", body: JSON.stringify({ notify }) });
      await onNotifyChange();
      toast({ title: notify ? "You'll get an email for new messages" : "Email alerts turned off for this chat" });
    } catch (error) {
      toast({ title: "Could not change alerts", description: error instanceof Error ? error.message : undefined, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(chat.email);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked: the address is visible to copy by hand.
    }
  };
  return (
    <div className="space-y-2 border-b p-3">
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon" className="h-8 w-8 lg:hidden" onClick={onBack} aria-label="Back to chats"><ArrowLeft className="h-4 w-4" /></Button>
        <div className="min-w-0 flex-1">
          <div className="truncate font-bold">{chat.team} · {locationLabel(chat.location)}</div>
          <button type="button" onClick={copy} className="flex max-w-full items-center gap-1 text-xs text-muted-foreground hover:text-foreground" title="Copy address">
            <span className="truncate">{chat.email}</span>
            {copied ? <Check className="h-3 w-3 shrink-0" /> : <Copy className="h-3 w-3 shrink-0" />}
          </button>
        </div>
        <Button size="icon" className="h-8 w-8 shrink-0" onClick={onNew} title="New conversation" aria-label="New conversation" data-testid="onboarding-new-conversation"><Plus className="h-4 w-4" /></Button>
      </div>
      {chat.myNotify !== null && (
        <label className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">{chat.myNotify ? <Bell className="h-3.5 w-3.5" /> : <BellOff className="h-3.5 w-3.5" />} Email me about new messages</span>
          <Switch checked={chat.myNotify} disabled={saving} onCheckedChange={(value) => void toggleNotify(value)} />
        </label>
      )}
    </div>
  );
}

function Thread({ chat, conversation, messages, onBack, onSent, onToast }: {
  chat: Chat;
  conversation: Conversation | null;
  messages: Message[] | null;
  onBack: () => void;
  onSent: () => Promise<void>;
  onToast: ReturnType<typeof useToast>["toast"];
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const bottomRef = useRef<HTMLDivElement>(null);
  const lastCount = useRef(0);

  useEffect(() => {
    if (messages && messages.length !== lastCount.current) {
      lastCount.current = messages.length;
      bottomRef.current?.scrollIntoView({ block: "end" });
    }
  }, [messages]);

  const send = async () => {
    const body = draft.trim();
    if (!body || !conversation || sending) return;
    setSending(true);
    try {
      await api(`/api/onboarding/conversations/${conversation.id}/messages`, { method: "POST", body: JSON.stringify({ body }) });
      setDraft("");
    } catch (error) {
      onToast({ title: "Your reply wasn't sent", description: error instanceof Error ? error.message : undefined, variant: "destructive" });
    } finally {
      await onSent();
      setSending(false);
    }
  };

  const markDone = async () => {
    if (!conversation) return;
    try {
      await api(`/api/onboarding/conversations/${conversation.id}/done`, { method: "POST" });
      await onSent();
    } catch (error) {
      onToast({ title: "Could not update", description: error instanceof Error ? error.message : undefined, variant: "destructive" });
    }
  };

  const toggle = (id: number) => setExpanded((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  return (
    <section className="flex min-w-0 flex-1 flex-col">
      <div className="flex items-center gap-2 border-b p-3">
        <Button variant="ghost" size="icon" className="h-8 w-8 md:hidden" onClick={onBack} aria-label="Back to conversations"><ArrowLeft className="h-4 w-4" /></Button>
        <div className="min-w-0 flex-1">
          <div className="truncate font-bold">{conversation?.contactName || conversation?.contactEmail || "…"}</div>
          <div className="truncate text-xs text-muted-foreground">
            {conversation?.contactName ? `${conversation.contactEmail} · ` : ""}{conversation?.subject}
          </div>
        </div>
        {conversation?.needsReply && (
          <Button variant="outline" size="sm" onClick={markDone} title="Clear 'needs a reply' without answering">
            <Check className="mr-1 h-4 w-4" /> Done
          </Button>
        )}
      </div>

      <div className="scrollbar-native min-h-0 flex-1 space-y-3 overflow-y-auto bg-muted/30 p-4">
        {messages === null ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
        ) : messages.map((message) => {
          const mine = message.direction === "out";
          const automatic = message.kind !== "message";
          const showFull = expanded.has(message.id);
          return (
            <div key={message.id} className={cn("flex", mine ? "justify-end" : "justify-start")}>
              <div className={cn("max-w-[85%] sm:max-w-[75%]")}>
                {automatic && (
                  <div className="mb-1 text-xs font-medium text-muted-foreground">
                    {message.kind === "bounce" ? "Delivery problem notice" : "Automatic reply"}
                  </div>
                )}
                <div
                  className={cn(
                    "whitespace-pre-wrap break-words rounded-2xl px-4 py-2.5 text-sm",
                    mine ? "rounded-br-md bg-primary text-primary-foreground" : "rounded-bl-md border bg-card",
                    automatic && "opacity-70",
                    message.sendStatus === "failed" && "border-2 border-destructive bg-card text-foreground",
                  )}
                >
                  {showFull ? message.fullText : message.body || <span className="italic text-muted-foreground">(no text)</span>}
                </div>
                {message.attachments.length > 0 && (
                  <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                    {message.attachments.map((attachment, index) => (
                      <div key={index} className="flex items-center gap-1"><Paperclip className="h-3 w-3" /> {attachment.filename}</div>
                    ))}
                    <div>Attachments aren't shown in the app yet.</div>
                  </div>
                )}
                <div className={cn("mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground", mine && "justify-end")}>
                  {mine && (message.sentBy || message.viaEmail) && <span>{[message.sentBy, message.viaEmail ? "by email" : ""].filter(Boolean).join(" · ")}</span>}
                  <span>{formatFullTime(message.createdAt)}</span>
                  {message.trimmed && (
                    <button type="button" className="underline hover:text-foreground" onClick={() => toggle(message.id)}>
                      {showFull ? "Show less" : "Show full email"}
                    </button>
                  )}
                </div>
                {message.sendStatus === "failed" && (
                  <div className="mt-1 flex items-start gap-1 text-xs text-destructive">
                    <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                    <span>Not sent{message.sendError ? `: ${message.sendError}` : ""}</span>
                  </div>
                )}
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      <form
        className="space-y-2 border-t p-3"
        onSubmit={(event) => { event.preventDefault(); void send(); }}
      >
        <Textarea
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void send();
            }
          }}
          placeholder={`Reply to ${conversation?.contactName || conversation?.contactEmail || "them"}…`}
          rows={3}
          className="resize-none"
          disabled={!conversation}
          data-testid="onboarding-reply"
        />
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-xs text-muted-foreground">Sends as {chat.email}</span>
          <Button type="submit" disabled={!draft.trim() || sending || !conversation} data-testid="onboarding-send">
            {sending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Send className="mr-2 h-4 w-4" />} Send
          </Button>
        </div>
      </form>
    </section>
  );
}

function NewConversationDialog({ open, onOpenChange, chat, onStarted }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  chat: Chat;
  onStarted: (conversationId: number) => Promise<void>;
}) {
  const { toast } = useToast();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (open) {
      setEmail("");
      setName("");
      setSubject(`Welcome to ${chat.team} at Transform Church`);
      setBody("");
    }
  }, [open, chat.team]);

  const start = async () => {
    setSending(true);
    try {
      const response = await api(`/api/onboarding/chats/${chat.id}/conversations`, { method: "POST", body: JSON.stringify({ email, name, subject, body }) });
      const result = await response.json() as { conversationId: number };
      onOpenChange(false);
      await onStarted(result.conversationId);
      toast({ title: "Email sent" });
    } catch (error) {
      toast({ title: "Not sent", description: error instanceof Error ? error.message : undefined, variant: "destructive" });
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New conversation</DialogTitle>
          <DialogDescription>Sends an email from {chat.email}. Their replies come back to this chat.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="new-email">Email</Label>
              <Input id="new-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="name@example.com" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-name">Name (optional)</Label>
              <Input id="new-name" value={name} onChange={(event) => setName(event.target.value)} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="new-subject">Subject</Label>
            <Input id="new-subject" value={subject} onChange={(event) => setSubject(event.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="new-body">Message</Label>
            <Textarea id="new-body" rows={6} value={body} onChange={(event) => setBody(event.target.value)} />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={start} disabled={sending || !email.trim() || !subject.trim() || !body.trim()}>
            {sending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Send className="mr-2 h-4 w-4" />} Send
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type ChatForm = { id: number | null; location: string; team: string; address: string; addressEdited: boolean; senderName: string; members: Member[] };

const emptyForm = (): ChatForm => ({ id: null, location: "rutherford", team: "", address: "", addressEdited: false, senderName: "", members: [] });

function ManageChatsDialog({ open, onOpenChange, data, onSaved }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: ChatsResponse;
  onSaved: () => Promise<void>;
}) {
  const { toast } = useToast();
  const [form, setForm] = useState<ChatForm | null>(null);
  const [newMember, setNewMember] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) {
      setForm(null);
      setNewMember("");
    }
  }, [open]);

  const update = (patch: Partial<ChatForm>) => setForm((current) => {
    if (!current) return current;
    const next = { ...current, ...patch };
    if (!next.addressEdited && ("team" in patch || "location" in patch)) {
      next.address = [slug(next.team), slug(next.location)].filter(Boolean).join(".");
    }
    return next;
  });

  const addMember = () => {
    const email = newMember.trim().toLowerCase();
    if (!form || !email) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      toast({ title: "That doesn't look like an email address", variant: "destructive" });
      return;
    }
    if (!form.members.some((member) => member.email === email)) update({ members: [...form.members, { email, notify: true }] });
    setNewMember("");
  };

  const save = async () => {
    if (!form) return;
    setSaving(true);
    try {
      const body = JSON.stringify({ location: form.location, team: form.team, address: form.address, senderName: form.senderName, members: form.members });
      await api(form.id ? `/api/onboarding/chats/${form.id}` : "/api/onboarding/chats", { method: form.id ? "PUT" : "POST", body });
      await onSaved();
      toast({ title: form.id ? "Chat saved" : "Chat added", description: `${form.address}@${data.domain}` });
      setForm(null);
    } catch (error) {
      toast({ title: "Not saved", description: error instanceof Error ? error.message : undefined, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const remove = async (chat: Chat) => {
    if (!window.confirm(`Delete the ${chat.team} · ${locationLabel(chat.location)} chat and all of its conversations? Email sent to ${chat.email} will bounce afterward. This can't be undone.`)) return;
    try {
      await api(`/api/onboarding/chats/${chat.id}`, { method: "DELETE" });
      await onSaved();
      toast({ title: "Chat deleted" });
    } catch (error) {
      toast({ title: "Not deleted", description: error instanceof Error ? error.message : undefined, variant: "destructive" });
    }
  };

  const userName = (email: string) => data.users?.find((user) => user.email === email)?.name;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{form ? (form.id ? "Edit chat" : "Add a chat") : "Manage chats"}</DialogTitle>
          <DialogDescription>
            {form ? "Each chat gets its own email address. Only the people listed can see it (admins see every chat)." : "Add a chat for each team at each location, and choose who can see it."}
          </DialogDescription>
        </DialogHeader>

        {!form ? (
          <div className="space-y-4">
            <div className="scrollbar-native max-h-[50dvh] space-y-4 overflow-y-auto pr-1">
              {data.chats.length === 0 && <p className="text-sm text-muted-foreground">No chats yet.</p>}
              {LOCATIONS.map((location) => ({ ...location, chats: data.chats.filter((chat) => chat.location === location.value) }))
                .concat([...new Set(data.chats.map((chat) => chat.location))].filter((value) => !LOCATIONS.some((location) => location.value === value)).map((value) => ({ value, label: locationLabel(value), chats: data.chats.filter((chat) => chat.location === value) })))
                .filter((group) => group.chats.length)
                .map((group) => (
                  <div key={group.value}>
                    <div className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">{group.label}</div>
                    <div className="divide-y rounded-md border">
                      {group.chats.map((chat) => (
                        <div key={chat.id} className="flex items-center gap-3 p-3">
                          <div className="min-w-0 flex-1">
                            <div className="font-medium">{chat.team}</div>
                            <div className="truncate text-xs text-muted-foreground">{chat.email}</div>
                            <div className="truncate text-xs text-muted-foreground">
                              {chat.members?.length ? chat.members.map((member) => userName(member.email) ?? member.email).join(", ") : "Admins only"}
                            </div>
                          </div>
                          <Button variant="ghost" size="icon" aria-label={`Edit ${chat.team}`} onClick={() => setForm({ id: chat.id, location: chat.location, team: chat.team, address: chat.address, addressEdited: true, senderName: chat.senderName, members: chat.members ?? [] })}>
                            <Pencil className="h-4 w-4" />
                          </Button>
                          <Button variant="ghost" size="icon" aria-label={`Delete ${chat.team}`} onClick={() => void remove(chat)}>
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
            </div>
            <Button onClick={() => setForm(emptyForm())}><Plus className="mr-2 h-4 w-4" /> Add a chat</Button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Location</Label>
                <Select value={form.location} onValueChange={(value) => update({ location: value })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {LOCATIONS.map((location) => <SelectItem key={location.value} value={location.value}>{location.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="chat-team">Team</Label>
                <Input id="chat-team" list="onboarding-team-suggestions" value={form.team} onChange={(event) => update({ team: event.target.value })} placeholder="Production" />
                <datalist id="onboarding-team-suggestions">
                  {TEAM_SUGGESTIONS.map((team) => <option key={team} value={team} />)}
                </datalist>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="chat-address">Email address</Label>
              <div className="flex items-center gap-2">
                <Input id="chat-address" value={form.address} onChange={(event) => update({ address: event.target.value.toLowerCase(), addressEdited: true })} placeholder="production.lyndhurst" />
                <span className="shrink-0 text-sm text-muted-foreground">@{data.domain}</span>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="chat-sender">Sender name on replies</Label>
              <Input id="chat-sender" value={form.senderName} onChange={(event) => update({ senderName: event.target.value })} placeholder={`Transform Church ${form.team || "Production"}`} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="chat-member">Who can see this chat</Label>
              <p className="text-xs text-muted-foreground">Use the email they sign in to this site with. People with “Email alerts” on get an email for each new message.</p>
              <div className="flex gap-2">
                <Input
                  id="chat-member"
                  list="onboarding-user-emails"
                  value={newMember}
                  onChange={(event) => setNewMember(event.target.value)}
                  onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addMember(); } }}
                  placeholder="name@transformchurch.com"
                />
                <datalist id="onboarding-user-emails">
                  {(data.users ?? []).map((user) => <option key={user.email} value={user.email}>{user.name}</option>)}
                </datalist>
                <Button type="button" variant="outline" onClick={addMember}>Add</Button>
              </div>
              <div className="scrollbar-native max-h-56 divide-y overflow-y-auto rounded-md border">
                {form.members.length === 0 ? (
                  <p className="p-3 text-sm text-muted-foreground">Nobody yet. Only admins will see this chat.</p>
                ) : form.members.map((member) => (
                  <div key={member.email} className="flex items-center gap-3 p-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm">{userName(member.email) ?? member.email}</div>
                      {userName(member.email) && <div className="truncate text-xs text-muted-foreground">{member.email}</div>}
                    </div>
                    <label className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                      Email alerts
                      <Switch checked={member.notify} onCheckedChange={(notify) => update({ members: form.members.map((entry) => entry.email === member.email ? { ...entry, notify } : entry) })} />
                    </label>
                    <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" aria-label={`Remove ${member.email}`} onClick={() => update({ members: form.members.filter((entry) => entry.email !== member.email) })}>
                      <X className="h-4 w-4" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setForm(null)}>Back</Button>
              <Button onClick={save} disabled={saving || !form.team.trim() || !form.address.trim()}>
                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />} {form.id ? "Save" : "Add chat"}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
