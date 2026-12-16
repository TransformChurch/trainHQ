import { useEffect, useRef, useState } from "react";
import { Loader2, Mail, MessageSquare, Send, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";

const BASE = import.meta.env.VITE_API_URL?.replace(/\/$/, "") ?? import.meta.env.BASE_URL.replace(/\/$/, "");

type BroadcastGroupOption = { id: string; name: string };
type BroadcastListOption = { id: string; name: string; totalPeople: number | null; refreshedAt: string | null };
type BroadcastSourceType = "pco_group" | "pco_list" | "csv";
type BroadcastSources = {
  groups: BroadcastGroupOption[];
  groupsError?: string;
  lists: BroadcastListOption[];
  listsError?: string;
  maxPeople: number;
  standardPeople: number;
  smsConfigured: boolean;
};
type BroadcastCsvRow = { name: string; phone: string; email: string };
type BroadcastRecipientPreview = { name: string; contact: string; valid: boolean; reason?: string };
type BroadcastCostEstimate = { segments: number; pricePerSegment: number; currency: string; estimatedTotal: number };
type BroadcastPreview = {
  recipientCount: number;
  validCount: number;
  invalidCount: number;
  recipients: BroadcastRecipientPreview[];
  cost: BroadcastCostEstimate | null;
};
type BroadcastRecipientResult = { name: string; contact: string; status: "pending" | "sending" | "sent" | "failed" | "skipped"; error: string | null };
type GroupBroadcast = {
  id: number;
  name: string;
  channel: "sms" | "email";
  subject: string | null;
  message: string;
  sourceType: BroadcastSourceType;
  sourceGroupIds: string[];
  recipientCount: number;
  successCount: number;
  failureCount: number;
  skippedCount: number;
  status: "sending" | "done" | "stopped";
  statusDetail: string | null;
  estimatedCostUsd: string | null;
  sentByUserId: string;
  sentAt: string;
};

async function api(path: string, options?: RequestInit): Promise<Response> {
  const token = sessionStorage.getItem("auth_bearer_token");
  const response = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      ...(options?.body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options?.headers,
    },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: "Request failed." }));
    throw new Error(body.error || "Request failed.");
  }
  return response;
}

// Extracted from the Reporting page's "Group Texting" card (2026-10-02) into
// its own admin-only page under Tools > Messaging. Logic is unchanged from
// that card -- see routes/groupBroadcasts.ts for the backend.
export default function Messaging() {
  const { toast } = useToast();

  const [broadcastSources, setBroadcastSources] = useState<BroadcastSources | null>(null);
  const [broadcastSourcesLoading, setBroadcastSourcesLoading] = useState(false);
  const [broadcastSourcesError, setBroadcastSourcesError] = useState("");
  const [broadcastChannel, setBroadcastChannel] = useState<"sms" | "email">("sms");
  const [broadcastSourceType, setBroadcastSourceType] = useState<BroadcastSourceType>("pco_group");
  const [broadcastGroupIds, setBroadcastGroupIds] = useState<string[]>([]);
  const [broadcastListIds, setBroadcastListIds] = useState<string[]>([]);
  const [broadcastListSearch, setBroadcastListSearch] = useState("");
  const [broadcastCsvRows, setBroadcastCsvRows] = useState<BroadcastCsvRow[]>([]);
  const [broadcastCsvFileName, setBroadcastCsvFileName] = useState("");
  const [broadcastName, setBroadcastName] = useState("");
  const [broadcastSubject, setBroadcastSubject] = useState("");
  const [broadcastMessage, setBroadcastMessage] = useState("");
  const [broadcastPreview, setBroadcastPreview] = useState<BroadcastPreview | null>(null);
  const [broadcastPreviewing, setBroadcastPreviewing] = useState(false);
  const [broadcastSending, setBroadcastSending] = useState(false);
  const [broadcastHistory, setBroadcastHistory] = useState<GroupBroadcast[]>([]);
  const [broadcastHistoryLoading, setBroadcastHistoryLoading] = useState(false);
  const [broadcastConfirmLarge, setBroadcastConfirmLarge] = useState(false);
  const [expandedRecipients, setExpandedRecipients] = useState<BroadcastRecipientResult[] | null>(null);
  const expandedIdRef = useRef<number | null>(null);
  const [expandedBroadcastId, setExpandedBroadcastId] = useState<number | null>(null);

  const reconnectUrl = (() => {
    const returnTo = `${window.location.origin}${import.meta.env.BASE_URL.replace(/\/$/, "")}/messaging`;
    return `${BASE}/api/auth/planning-center/start?return_to=${encodeURIComponent(returnTo)}`;
  })();

  const loadBroadcastSources = async () => {
    setBroadcastSourcesLoading(true);
    setBroadcastSourcesError("");
    try {
      const response = await api("/api/group-broadcasts/sources");
      setBroadcastSources(await response.json() as BroadcastSources);
    } catch (error) {
      setBroadcastSourcesError(error instanceof Error ? error.message : "Could not load Planning Center groups and lists.");
    } finally {
      setBroadcastSourcesLoading(false);
    }
  };

  const loadBroadcastHistory = async () => {
    setBroadcastHistoryLoading(true);
    try {
      const response = await api("/api/group-broadcasts/history");
      setBroadcastHistory(await response.json() as GroupBroadcast[]);
    } catch (error) {
      toast({ title: "Could not load broadcast history", description: error instanceof Error ? error.message : "Request failed.", variant: "destructive" });
    } finally {
      setBroadcastHistoryLoading(false);
    }
  };

  useEffect(() => {
    loadBroadcastSources();
    loadBroadcastHistory();
  }, []);

  // Live progress while anything is still sending.
  const isSending = broadcastHistory.some((broadcast) => broadcast.status === "sending");
  useEffect(() => {
    if (!isSending) return;
    const timer = window.setInterval(async () => {
      try {
        const response = await api("/api/group-broadcasts/history");
        setBroadcastHistory(await response.json() as GroupBroadcast[]);
      } catch {
        // A missed refresh is fine; the next one catches up.
      }
    }, 3_000);
    return () => window.clearInterval(timer);
  }, [isSending]);

  // A new preview means a new audience, so the big-event tick starts over.
  useEffect(() => setBroadcastConfirmLarge(false), [broadcastPreview]);

  const toggleBroadcastDetails = async (id: number) => {
    const next = expandedIdRef.current === id ? null : id;
    expandedIdRef.current = next;
    setExpandedBroadcastId(next);
    setExpandedRecipients(null);
    if (next === null) return;
    try {
      const response = await api(`/api/group-broadcasts/${id}/recipients`);
      const rows = await response.json() as BroadcastRecipientResult[];
      if (expandedIdRef.current === id) setExpandedRecipients(rows);
    } catch (error) {
      toast({ title: "Could not load recipients", description: error instanceof Error ? error.message : "Request failed.", variant: "destructive" });
    }
  };

  const stopBroadcast = async (broadcast: GroupBroadcast) => {
    if (!window.confirm("Stop this send? Anyone not messaged yet won't be. Messages already sent can't be recalled.")) return;
    try {
      await api(`/api/group-broadcasts/${broadcast.id}/stop`, { method: "POST" });
      toast({ title: "Send stopped" });
    } catch (error) {
      toast({ title: "Could not stop the send", description: error instanceof Error ? error.message : "Request failed.", variant: "destructive" });
    }
    await loadBroadcastHistory();
  };

  const toggleBroadcastGroup = (id: string, checked: boolean) => {
    setBroadcastGroupIds((current) => (checked ? [...current, id] : current.filter((value) => value !== id)));
    setBroadcastPreview(null); // stale once the selection changes
  };

  const toggleBroadcastList = (id: string, checked: boolean) => {
    setBroadcastListIds((current) => (checked ? [...current, id] : current.filter((value) => value !== id)));
    setBroadcastPreview(null); // stale once the selection changes
  };

  const listSearch = broadcastListSearch.trim().toLowerCase();
  const visibleLists = (broadcastSources?.lists ?? []).filter((list) => list.name.toLowerCase().includes(listSearch));
  const selectedLists = (broadcastSources?.lists ?? []).filter((list) => broadcastListIds.includes(list.id));

  const hasRecipientSource = broadcastSourceType === "pco_group"
    ? broadcastGroupIds.length > 0
    : broadcastSourceType === "pco_list" ? broadcastListIds.length > 0 : broadcastCsvRows.length > 0;
  const missingSourceMessage = broadcastSourceType === "pco_group"
    ? "Select at least one group first"
    : broadcastSourceType === "pco_list" ? "Select at least one list first" : "Upload a CSV first";
  // A list's name doesn't show who is on it, so a list send always has to be
  // previewed first.
  const needsListPreview = broadcastSourceType === "pco_list" && !broadcastPreview;
  const isLargeSend = Boolean(broadcastPreview && broadcastSources && broadcastPreview.validCount > broadcastSources.standardPeople);

  // Tolerant of either column order and of a name/phone/email CSV in any
  // arrangement: whichever cell looks like an email wins that slot, whichever
  // remaining cell has 7+ digits is the phone, and whatever's left is the
  // name. A header row is detected and dropped by checking whether the first
  // row actually resolved a phone or email at all.
  const parseBroadcastCsvRow = (cells: string[]): BroadcastCsvRow => {
    const emailIndex = cells.findIndex((cell) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cell));
    const phoneIndex = cells.findIndex((cell, index) => index !== emailIndex && (cell.match(/\d/g)?.length ?? 0) >= 7);
    const used = new Set([emailIndex, phoneIndex].filter((index) => index !== -1));
    const name = cells.find((_, index) => !used.has(index)) ?? "";
    return {
      name,
      phone: phoneIndex !== -1 ? cells[phoneIndex] : "",
      email: emailIndex !== -1 ? cells[emailIndex] : "",
    };
  };

  const handleBroadcastCsvFile = async (file: File) => {
    setBroadcastCsvFileName(file.name);
    const content = await file.text();
    const rows = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.split(",").map((cell) => cell.trim().replace(/^"|"$/g, "")));
    const parsedRows = rows.map(parseBroadcastCsvRow);
    const looksLikeHeader = parsedRows.length > 0 && !parsedRows[0].phone && !parsedRows[0].email;
    const dataRows = looksLikeHeader ? parsedRows.slice(1) : parsedRows;
    setBroadcastCsvRows(dataRows.filter((row) => row.phone || row.email));
    setBroadcastPreview(null);
  };

  const previewBroadcastRecipients = async () => {
    if (!hasRecipientSource) {
      toast({ title: missingSourceMessage, variant: "destructive" });
      return;
    }
    setBroadcastPreviewing(true);
    try {
      const response = await api("/api/group-broadcasts/send", {
        method: "POST",
        body: JSON.stringify({
          channel: broadcastChannel,
          message: broadcastMessage,
          sourceType: broadcastSourceType,
          groupIds: broadcastSourceType === "pco_group" ? broadcastGroupIds : undefined,
          listIds: broadcastSourceType === "pco_list" ? broadcastListIds : undefined,
          recipients: broadcastSourceType === "csv" ? broadcastCsvRows : undefined,
          dryRun: true,
        }),
      });
      setBroadcastPreview(await response.json() as BroadcastPreview);
    } catch (error) {
      toast({ title: "Could not resolve recipients", description: error instanceof Error ? error.message : "Request failed.", variant: "destructive" });
    } finally {
      setBroadcastPreviewing(false);
    }
  };

  const sendBroadcast = async () => {
    if (!broadcastMessage.trim()) {
      toast({ title: "Write a message first", variant: "destructive" });
      return;
    }
    if (broadcastChannel === "email" && !broadcastSubject.trim()) {
      toast({ title: "Write a subject line first", variant: "destructive" });
      return;
    }
    if (!hasRecipientSource) {
      toast({ title: missingSourceMessage, variant: "destructive" });
      return;
    }
    if (needsListPreview) {
      toast({ title: "Preview recipients first", variant: "destructive" });
      return;
    }
    const costNote = broadcastChannel === "sms" && broadcastPreview?.cost
      ? ` (est. $${broadcastPreview.cost.estimatedTotal.toFixed(2)})`
      : "";
    const recipientNote = broadcastPreview ? broadcastPreview.validCount.toLocaleString() : "the selected";
    if (!window.confirm(`Send this ${broadcastChannel === "sms" ? "text" : "email"} to ${recipientNote} recipient(s)${costNote}? This can't be undone.`)) return;
    setBroadcastSending(true);
    try {
      const response = await api("/api/group-broadcasts/send", {
        method: "POST",
        body: JSON.stringify({
          name: broadcastName.trim(),
          channel: broadcastChannel,
          subject: broadcastChannel === "email" ? broadcastSubject.trim() : undefined,
          message: broadcastMessage.trim(),
          confirmLarge: isLargeSend && broadcastConfirmLarge,
          sourceType: broadcastSourceType,
          groupIds: broadcastSourceType === "pco_group" ? broadcastGroupIds : undefined,
          listIds: broadcastSourceType === "pco_list" ? broadcastListIds : undefined,
          recipients: broadcastSourceType === "csv" ? broadcastCsvRows : undefined,
        }),
      });
      const broadcast = await response.json() as GroupBroadcast;
      toast({
        title: `Sending ${broadcastChannel === "sms" ? "text" : "email"}`,
        description: `Going out to ${(broadcast.recipientCount - broadcast.skippedCount).toLocaleString()} people. Progress is under Recent sends, and you can leave this page.`,
      });
      setBroadcastName("");
      setBroadcastSubject("");
      setBroadcastMessage("");
      setBroadcastGroupIds([]);
      setBroadcastListIds([]);
      setBroadcastListSearch("");
      setBroadcastCsvRows([]);
      setBroadcastCsvFileName("");
      setBroadcastPreview(null);
      await loadBroadcastHistory();
    } catch (error) {
      toast({ title: "Could not send", description: error instanceof Error ? error.message : "Request failed.", variant: "destructive" });
    } finally {
      setBroadcastSending(false);
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 md:p-8">
      <div>
        <h1 className="flex items-center gap-3 text-3xl font-bold tracking-tight">
          <MessageSquare className="h-8 w-8 text-primary" /> Messaging
        </h1>
        <p className="mt-2 text-muted-foreground">
          Send a one-way text (via Twilio) or email (via Resend) to a Planning Center Group, a Planning Center
          List, or a CSV list.
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Mail className="h-5 w-5" /> Group Texting</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          {broadcastChannel === "sms" && broadcastSources && !broadcastSources.smsConfigured && (
            <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
              Twilio isn&apos;t configured yet for this site -- texts can be composed and previewed below, but sending
              will fail until TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and a sender (TWILIO_MESSAGING_SERVICE_SID or
              TWILIO_FROM_NUMBER) are set as Worker secrets.
            </div>
          )}

          <div className="space-y-3">
            <Label>Channel</Label>
            <RadioGroup
              value={broadcastChannel}
              onValueChange={(value) => { setBroadcastChannel(value as "sms" | "email"); setBroadcastPreview(null); }}
              className="flex flex-wrap gap-6"
            >
              <div className="flex items-center gap-2">
                <RadioGroupItem value="sms" id="broadcast-channel-sms" />
                <Label htmlFor="broadcast-channel-sms" className="font-normal">Text (SMS)</Label>
              </div>
              <div className="flex items-center gap-2">
                <RadioGroupItem value="email" id="broadcast-channel-email" />
                <Label htmlFor="broadcast-channel-email" className="font-normal">Email</Label>
              </div>
            </RadioGroup>
          </div>

          <div className="max-w-sm space-y-2">
            <Label htmlFor="broadcast-name">Label (optional)</Label>
            <Input
              id="broadcast-name"
              value={broadcastName}
              onChange={(event) => setBroadcastName(event.target.value)}
              placeholder="e.g. Wednesday night reminder"
            />
          </div>

          {broadcastChannel === "email" && (
            <div className="max-w-lg space-y-2">
              <Label htmlFor="broadcast-subject">Subject</Label>
              <Input
                id="broadcast-subject"
                value={broadcastSubject}
                onChange={(event) => setBroadcastSubject(event.target.value)}
                placeholder="This Wednesday at Transform Youth"
              />
            </div>
          )}

          <div className="max-w-lg space-y-2">
            <Label htmlFor="broadcast-message">Message</Label>
            <Textarea
              id="broadcast-message"
              value={broadcastMessage}
              onChange={(event) => { setBroadcastMessage(event.target.value); setBroadcastPreview(null); }}
              rows={3}
              placeholder="See you tonight at 7pm!"
            />
            {broadcastChannel === "sms" && (
              <p className="text-xs text-muted-foreground">
                {broadcastMessage.length} character{broadcastMessage.length === 1 ? "" : "s"}
                {broadcastMessage.length > 160 ? ` (${Math.ceil(broadcastMessage.length / 153)} SMS segments, roughly)` : ""}
              </p>
            )}
          </div>

          <div className="space-y-3">
            <Label>Send to</Label>
            <RadioGroup
              value={broadcastSourceType}
              onValueChange={(value) => { setBroadcastSourceType(value as BroadcastSourceType); setBroadcastPreview(null); }}
              className="flex flex-wrap gap-6"
            >
              <div className="flex items-center gap-2">
                <RadioGroupItem value="pco_group" id="broadcast-source-group" />
                <Label htmlFor="broadcast-source-group" className="font-normal">A Planning Center Group</Label>
              </div>
              <div className="flex items-center gap-2">
                <RadioGroupItem value="pco_list" id="broadcast-source-list" />
                <Label htmlFor="broadcast-source-list" className="font-normal">A Planning Center List</Label>
              </div>
              <div className="flex items-center gap-2">
                <RadioGroupItem value="csv" id="broadcast-source-csv" />
                <Label htmlFor="broadcast-source-csv" className="font-normal">Upload a CSV</Label>
              </div>
            </RadioGroup>

            {broadcastSourceType === "pco_group" ? (
              <>
                {broadcastSourcesError && (
                  <div className="flex items-center gap-2 text-sm text-destructive">
                    <span>{broadcastSourcesError}</span>
                    <Button type="button" size="sm" variant="outline" onClick={loadBroadcastSources}>Try again</Button>
                  </div>
                )}
                {broadcastSourcesLoading && <p className="text-sm text-muted-foreground">Loading Planning Center groups…</p>}
                {broadcastSources?.groupsError ? (
                  <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
                    <p>{broadcastSources.groupsError}</p>
                    <div className="mt-2 flex gap-2">
                      <Button type="button" size="sm" onClick={() => window.location.assign(reconnectUrl)}>Reconnect Church Center</Button>
                      <Button type="button" size="sm" variant="outline" onClick={loadBroadcastSources}>Retry</Button>
                    </div>
                  </div>
                ) : (
                  broadcastSources && !broadcastSources.groups.length && <p className="text-xs text-muted-foreground">No Planning Center groups found.</p>
                )}
                {broadcastSources && (
                  <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border p-2">
                    {broadcastSources.groups.map((group) => (
                      <label key={group.id} className="flex items-center gap-2 rounded px-2 py-1 text-sm hover:bg-background">
                        <input
                          type="checkbox"
                          className="h-4 w-4 rounded border-input"
                          checked={broadcastGroupIds.includes(group.id)}
                          onChange={(event) => toggleBroadcastGroup(group.id, event.target.checked)}
                        />
                        {group.name}
                      </label>
                    ))}
                  </div>
                )}
              </>
            ) : broadcastSourceType === "pco_list" ? (
              <div className="space-y-2">
                {broadcastSourcesError && (
                  <div className="flex items-center gap-2 text-sm text-destructive">
                    <span>{broadcastSourcesError}</span>
                    <Button type="button" size="sm" variant="outline" onClick={loadBroadcastSources}>Try again</Button>
                  </div>
                )}
                {broadcastSourcesLoading && <p className="text-sm text-muted-foreground">Loading Planning Center lists…</p>}
                {broadcastSources?.listsError && (
                  <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
                    <p>{broadcastSources.listsError}</p>
                    <div className="mt-2 flex gap-2">
                      <Button type="button" size="sm" onClick={() => window.location.assign(reconnectUrl)}>Reconnect Church Center</Button>
                      <Button type="button" size="sm" variant="outline" onClick={loadBroadcastSources}>Retry</Button>
                    </div>
                  </div>
                )}
                {broadcastSources && !broadcastSources.listsError && !broadcastSources.lists.length && (
                  <p className="text-xs text-muted-foreground">No Planning Center lists found.</p>
                )}
                {broadcastSources && broadcastSources.lists.length > 0 && (
                  <>
                    <Input
                      className="max-w-md"
                      value={broadcastListSearch}
                      onChange={(event) => setBroadcastListSearch(event.target.value)}
                      placeholder={`Search ${broadcastSources.lists.length} lists`}
                      aria-label="Search Planning Center lists"
                    />
                    <div className="max-h-64 space-y-1 overflow-y-auto rounded-md border p-2">
                      {visibleLists.map((list) => {
                        const tooBig = list.totalPeople !== null && list.totalPeople > broadcastSources.maxPeople;
                        const checked = broadcastListIds.includes(list.id);
                        return (
                          <label
                            key={list.id}
                            className={`flex items-center gap-2 rounded px-2 py-1 text-sm ${tooBig ? "text-muted-foreground" : "hover:bg-background"}`}
                          >
                            <input
                              type="checkbox"
                              className="h-4 w-4 shrink-0 rounded border-input"
                              checked={checked}
                              disabled={tooBig && !checked}
                              onChange={(event) => toggleBroadcastList(list.id, event.target.checked)}
                            />
                            <span className="min-w-0 flex-1 break-words">{list.name}</span>
                            <span className="shrink-0 text-right text-xs text-muted-foreground">
                              {list.totalPeople !== null && `${list.totalPeople.toLocaleString()} people`}
                              {tooBig ? " · too large" : list.refreshedAt ? ` · updated ${new Date(list.refreshedAt).toLocaleDateString()}` : ""}
                            </span>
                          </label>
                        );
                      })}
                      {!visibleLists.length && <p className="px-2 py-1 text-sm text-muted-foreground">No lists match that search.</p>}
                    </div>
                    {selectedLists.length > 0 && (
                      <p className="text-xs text-muted-foreground">Selected: {selectedLists.map((list) => list.name).join(", ")}</p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      Up to {broadcastSources.standardPeople.toLocaleString()} people per send, or {broadcastSources.maxPeople.toLocaleString()} for
                      a big event. Members are read from Planning Center when you preview and again when you send.
                    </p>
                  </>
                )}
              </div>
            ) : (
              <div className="max-w-md space-y-2">
                <Input
                  type="file"
                  accept=".csv,text/csv"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) handleBroadcastCsvFile(file);
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  One row per person -- a name column plus a phone number and/or email column, in any order (a header
                  row is fine). Only the column the chosen channel needs has to be filled in for a given row.
                </p>
                {broadcastCsvFileName && (
                  <p className="text-xs text-muted-foreground">
                    {broadcastCsvFileName}: {broadcastCsvRows.length} row{broadcastCsvRows.length === 1 ? "" : "s"} read.
                  </p>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="outline" onClick={previewBroadcastRecipients} disabled={broadcastPreviewing}>
              {broadcastPreviewing && <Loader2 className="mr-2 h-4 w-4 animate-spin" />} Preview recipients
            </Button>
            {broadcastPreview && (
              <span className="text-sm text-muted-foreground">
                {broadcastPreview.validCount.toLocaleString()} will receive this
                {broadcastPreview.invalidCount ? `, ${broadcastPreview.invalidCount.toLocaleString()} skipped (no usable ${broadcastChannel === "sms" ? "phone number" : "email address"})` : ""}.
                {broadcastChannel === "sms" && broadcastPreview.cost && (
                  <> Estimated cost: ~${broadcastPreview.cost.estimatedTotal.toFixed(2)} {broadcastPreview.cost.currency}
                    {" "}({broadcastPreview.cost.segments} segment{broadcastPreview.cost.segments === 1 ? "" : "s"} ×{" "}
                    {broadcastPreview.validCount} recipient{broadcastPreview.validCount === 1 ? "" : "s"} × ~$
                    {broadcastPreview.cost.pricePerSegment.toFixed(4)}/segment, Twilio's current baseline US rate --
                    the actual per-message price depends on each recipient's carrier).</>
                )}
                {broadcastChannel === "sms" && !broadcastPreview.cost && (
                  <> Cost estimate unavailable (Twilio pricing couldn&apos;t be read -- check that Twilio is configured).</>
                )}
              </span>
            )}
          </div>

          {broadcastPreview && broadcastPreview.invalidCount > 0 && (
            <div className="max-h-32 space-y-1 overflow-y-auto rounded-md border border-amber-200 bg-amber-50/50 p-2 text-xs">
              {broadcastPreview.recipients.filter((recipient) => !recipient.valid).map((recipient, index) => (
                <p key={index} className="text-amber-900">
                  {recipient.name || "(no name)"}{recipient.contact ? ` -- ${recipient.contact}` : ""}: {recipient.reason}
                </p>
              ))}
            </div>
          )}

          {isLargeSend && broadcastPreview && (
            <label className="flex max-w-lg items-start gap-2 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-input"
                checked={broadcastConfirmLarge}
                onChange={(event) => setBroadcastConfirmLarge(event.target.checked)}
              />
              <span>This is a big-event send. I mean to message all {broadcastPreview.validCount.toLocaleString()} people.</span>
            </label>
          )}

          <div>
            <Button
              onClick={sendBroadcast}
              disabled={
                broadcastSending ||
                !broadcastMessage.trim() ||
                (broadcastChannel === "email" && !broadcastSubject.trim()) ||
                !hasRecipientSource ||
                needsListPreview ||
                (isLargeSend && !broadcastConfirmLarge)
              }
            >
              {broadcastSending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Send className="mr-2 h-4 w-4" />}
              Send{broadcastPreview ? ` to ${broadcastPreview.validCount.toLocaleString()}` : ""}
            </Button>
            {hasRecipientSource && needsListPreview && (
              <p className="mt-2 text-xs text-muted-foreground">Preview recipients before sending to a list.</p>
            )}
          </div>

          <div className="border-t pt-4">
            <h3 className="font-semibold">Recent sends</h3>
            {broadcastHistoryLoading && <p className="mt-2 text-sm text-muted-foreground">Loading…</p>}
            {!broadcastHistoryLoading && !broadcastHistory.length && (
              <p className="mt-2 text-sm text-muted-foreground">Nothing sent yet.</p>
            )}
            <div className="mt-2 divide-y rounded-lg border">
              {broadcastHistory.map((broadcast) => {
                const total = broadcast.recipientCount - broadcast.skippedCount;
                const finished = broadcast.successCount + broadcast.failureCount;
                const percent = total > 0 ? Math.round((finished / total) * 100) : 0;
                return (
                  <div key={broadcast.id} className="p-3">
                    <div className="flex items-center justify-between gap-4">
                      <div>
                        <p className="font-medium">
                          <span className="mr-2 inline-block rounded bg-muted px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                            {broadcast.channel === "sms" ? "Text" : "Email"}
                          </span>
                          {broadcast.name || broadcast.subject || broadcast.message.slice(0, 60)}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {new Date(broadcast.sentAt).toLocaleString()} · {broadcast.successCount.toLocaleString()} sent
                          {broadcast.failureCount ? `, ${broadcast.failureCount.toLocaleString()} failed` : ""}
                          {broadcast.skippedCount > 0 ? `, ${broadcast.skippedCount.toLocaleString()} skipped` : ""} of{" "}
                          {broadcast.recipientCount.toLocaleString()}
                          {broadcast.estimatedCostUsd ? ` · est. $${Number(broadcast.estimatedCostUsd).toFixed(2)}` : ""}
                        </p>
                      </div>
                      <div className="flex shrink-0 gap-2">
                        {broadcast.status === "sending" && (
                          <Button size="sm" variant="destructive" onClick={() => stopBroadcast(broadcast)}>
                            <Square className="mr-1 h-3 w-3" /> Stop
                          </Button>
                        )}
                        <Button size="sm" variant="outline" onClick={() => toggleBroadcastDetails(broadcast.id)}>
                          {expandedBroadcastId === broadcast.id ? "Hide" : "Details"}
                        </Button>
                      </div>
                    </div>
                    {broadcast.status === "sending" && (
                      <div className="mt-2">
                        <div
                          className="h-2 overflow-hidden rounded bg-muted"
                          role="progressbar"
                          aria-label="Send progress"
                          aria-valuenow={percent}
                          aria-valuemin={0}
                          aria-valuemax={100}
                        >
                          <div className="h-full bg-primary transition-all" style={{ width: `${percent}%` }} />
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">Sending: {finished.toLocaleString()} of {total.toLocaleString()} ({percent}%)</p>
                      </div>
                    )}
                    {broadcast.status === "stopped" && (
                      <p className="mt-2 text-xs text-destructive">{broadcast.statusDetail || "Stopped"}</p>
                    )}
                    {expandedBroadcastId === broadcast.id && (
                      <div className="mt-3 space-y-2">
                        {broadcast.subject && <p className="text-sm font-medium">{broadcast.subject}</p>}
                        <p className="whitespace-pre-wrap rounded-md bg-muted/40 p-2 text-sm">{broadcast.message}</p>
                        <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border p-2 text-xs">
                          {!expandedRecipients && <p className="text-muted-foreground">Loading…</p>}
                          {expandedRecipients && broadcast.recipientCount > expandedRecipients.length && (
                            <p className="text-muted-foreground">Showing {expandedRecipients.length} of {broadcast.recipientCount.toLocaleString()}, problems first.</p>
                          )}
                          {expandedRecipients?.map((recipient, index) => (
                            <p key={index} className={recipient.status === "failed" || recipient.status === "skipped" ? "text-destructive" : "text-foreground"}>
                              {recipient.name || "(no name)"} -- {recipient.contact || "—"}: {recipient.status}
                              {recipient.error ? ` (${recipient.error})` : ""}
                            </p>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
