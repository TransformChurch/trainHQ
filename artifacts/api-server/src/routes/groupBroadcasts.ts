// "Group Texting" (and, as of 2026-10-02, email) -- an admin-triggered,
// one-way broadcast sent to a Planning Center Group's members, a Planning
// Center People List, or a CSV-uploaded list, over SMS (Twilio) or email
// (Resend). On-demand only: compose a message, resolve recipients, queue
// them, and let lib/broadcastSender.ts send in the background while the admin
// UI shows progress and history.
//
// Planning Center Groups membership (GET /groups/v2/groups/{id}/memberships)
// is a documented, stable PCO Groups endpoint -- unlike the group *events/
// attendances* endpoint weeklyPulse.ts has to guess at for attendance
// counts, this one is just "who is in this group" and is not a guess.
import { Router, type IRouter, type Request, type Response } from "express";
import { db, groupBroadcastRecipientsTable, groupBroadcastsTable, type GroupBroadcast } from "@workspace/db";
import { desc, eq, sql } from "drizzle-orm";
import { requireToolAccess } from "../middlewares/requireToolAccess";
import { getValidPlanningCenterAccessToken } from "../lib/planningCenter";
import { isSmsConfigured, getEstimatedSmsPrice, countSmsSegments } from "../lib/sms";
import { resumeBroadcasts, runBroadcast, stopBroadcast } from "../lib/broadcastSender";
import { isAuthorizedWorkerCall } from "../lib/scheduledJobs";
import {
  PEOPLE_BASE,
  type JsonApiResource,
  planningCenterRequest,
  fetchCollection,
  relationshipId,
  text,
  firstValue,
} from "./reports";

const router: IRouter = Router();

// Same "not confirmed against Planning Center's docs the way Check-Ins was"
// caveat as weeklyPulse.ts's GROUPS_BASE -- duplicated locally rather than
// imported since reports.ts doesn't export it either.
const GROUPS_BASE = "https://api.planningcenteronline.com/groups/v2";

// Paced the same way reports.ts's own PEOPLE_BATCH_SIZE/PEOPLE_BATCH_DELAY_MS
// are -- see that file's 2026-10-01 comment for the rate-limit numbers these
// are tuned against. Duplicated locally rather than imported since those two
// constants aren't exported (only the functions that use them are).
const PEOPLE_BATCH_SIZE = 15;
const PEOPLE_BATCH_DELAY_MS = 2_000;

// Andrew, 2026-12-16: 5,000 people is the everyday limit; up to 10,000 for
// big events like Christmas and Easter, which takes an extra confirmation.
// Some Planning Center lists hold 25,000+ people, so there is still a ceiling.
export const STANDARD_RECIPIENTS = 5_000;
export const MAX_RECIPIENTS = 10_000;
const LIST_PAGE_CONCURRENCY = 4;

type Channel = "sms" | "email";
type SourceType = "pco_group" | "pco_list" | "csv";

function sendError(req: Request, res: Response, error: unknown, fallback: string) {
  const typed = error as Error & { status?: number; details?: string };
  req.log.error({ err: error, details: typed.details }, fallback);
  res.status(typed.status ?? 500).json({ error: typed.message || fallback });
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string" && value.length > 0) : [];
  } catch {
    return [];
  }
}

function toBroadcastJson(row: GroupBroadcast) {
  return {
    id: row.id,
    name: row.name,
    channel: row.channel,
    subject: row.subject,
    message: row.message,
    sourceType: row.sourceType,
    sourceGroupIds: parseJsonArray(row.sourceGroupIds),
    recipientCount: row.recipientCount,
    successCount: row.successCount,
    failureCount: row.failureCount,
    skippedCount: row.skippedCount,
    status: row.status,
    statusDetail: row.statusDetail,
    finishedAt: row.finishedAt,
    estimatedCostUsd: row.estimatedCostUsd,
    sentByUserId: row.sentByUserId,
    sentAt: row.sentAt,
  };
}

// US-centric best-effort E.164 normalizer: a bare 10-digit number is assumed
// US/Canada (+1), an 11-digit number starting with 1 gets a +, and anything
// already starting with + is taken as already in E.164 (loosely validated by
// digit count, 8-15 per the ITU E.164 max). Anything else is reported back
// as unparseable rather than guessed at further -- the admin reviews flagged
// numbers before sending (see the dryRun preview in POST /send) rather than
// risk silently mis-dialing a number this couldn't confidently normalize.
export function normalizePhoneToE164(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (hasPlus) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type RawRecipient = { name: string; phone: string | null; email: string | null };
type RecipientPreview = { name: string; contact: string; valid: boolean; reason?: string };

// "contact" is whichever field the chosen channel cares about (phone for
// sms, email for email) -- resolved once here so the rest of the route
// doesn't need to branch on channel again.
function normalizeRawRecipients(raw: RawRecipient[], channel: Channel): RecipientPreview[] {
  return raw.map(({ name, phone, email }) => {
    if (channel === "email") {
      if (!email) return { name, contact: "", valid: false, reason: "No email address on file" };
      const normalized = email.trim().toLowerCase();
      if (!EMAIL_PATTERN.test(normalized)) return { name, contact: email, valid: false, reason: "Could not read this as a valid email address" };
      return { name, contact: normalized, valid: true };
    }
    if (!phone) return { name, contact: "", valid: false, reason: "No phone number on file" };
    const normalized = normalizePhoneToE164(phone);
    if (!normalized) return { name, contact: phone, valid: false, reason: "Could not read this as a valid phone number" };
    return { name, contact: normalized, valid: true };
  });
}

// Collapses duplicate valid contacts (e.g. the same person turning up in two
// selected groups) so nobody gets messaged twice in one broadcast. Invalid
// entries are never deduped against each other -- there's nothing to key
// them on, and the admin should see each one flagged in the preview.
function dedupeByContact(recipients: RecipientPreview[]): RecipientPreview[] {
  const seen = new Set<string>();
  const result: RecipientPreview[] = [];
  for (const recipient of recipients) {
    if (recipient.valid) {
      if (seen.has(recipient.contact)) continue;
      seen.add(recipient.contact);
    }
    result.push(recipient);
  }
  return result;
}

// Exported for testing only (see groupBroadcasts.test.ts) -- not used
// outside this module otherwise.
export async function resolveRecipientsFromGroups(groupIds: string[], accessToken: string): Promise<RawRecipient[]> {
  const personIds = new Set<string>();
  for (const groupId of groupIds) {
    const memberships = await fetchCollection(
      `${GROUPS_BASE}/groups/${encodeURIComponent(groupId)}/memberships?per_page=100`,
      accessToken,
    );
    for (const membership of memberships.data) {
      const personId = relationshipId(membership, "person");
      if (personId) personIds.add(personId);
    }
  }

  return fetchContactsByPersonId([...personIds], accessToken);
}

// Picks the name, best phone (mobile first) and email for one person from
// their attributes and their own PhoneNumber/Email resources.
function toRawRecipient(id: string, attributes: Record<string, unknown>, contacts: JsonApiResource[]): RawRecipient {
  const name = [firstValue(attributes, "first_name"), firstValue(attributes, "last_name")].filter(Boolean).join(" ") || `Person ${id}`;
  const phones = contacts
    .filter((item) => item.type === "PhoneNumber")
    .map((item) => ({ number: text(item.attributes?.number), location: text(item.attributes?.location).toLowerCase() }))
    .filter((item) => item.number);
  const mobile = phones.find((phone) => phone.location.includes("mobile") || phone.location.includes("cell"))?.number;
  const emails = contacts.filter((item) => item.type === "Email").map((item) => text(item.attributes?.address)).filter(Boolean);
  return { name, phone: mobile || phones[0]?.number || null, email: emails[0] || null };
}

async function fetchContactsByPersonId(ids: string[], accessToken: string): Promise<RawRecipient[]> {
  const results: RawRecipient[] = [];
  const totalBatches = Math.ceil(ids.length / PEOPLE_BATCH_SIZE);
  for (let batchIndex = 0; batchIndex < totalBatches; batchIndex += 1) {
    const batch = ids.slice(batchIndex * PEOPLE_BATCH_SIZE, (batchIndex + 1) * PEOPLE_BATCH_SIZE);
    const batchResults = await Promise.all(batch.map(async (id): Promise<RawRecipient> => {
      try {
        const page = await planningCenterRequest(`${PEOPLE_BASE}/people/${encodeURIComponent(id)}?include=emails,phone_numbers`, accessToken);
        const included = Array.isArray(page.included) ? page.included as JsonApiResource[] : [];
        return toRawRecipient(id, page.data?.attributes ?? {}, included);
      } catch (error) {
        // Audit finding 1.10: an expired/revoked Planning Center access
        // token (401/403) was being swallowed here along with every other
        // per-person lookup failure, and reported to the admin as "No
        // phone number on file" / "No email address on file" -- actively
        // misleading, and for a broadcast that runs long enough for the
        // token to expire mid-batch, it silently drops every remaining
        // recipient instead of failing clearly. Once the token's bad, every
        // other call in this batch (and every later batch) will fail the
        // same way, so re-throw rather than keep masking it: the route's
        // own try/catch turns this into the same "reconnect Church Center"
        // error GET /sources already surfaces for this exact failure mode.
        // A genuine per-person issue (e.g. a 404 for a deleted person) is
        // the only thing this fallback is meant to cover.
        const status = (error as { status?: number }).status;
        if (status === 401 || status === 403) throw error;
        return { name: `Person ${id}`, phone: null, email: null };
      }
    }));
    results.push(...batchResults);
    if (batchIndex < totalBatches - 1) await new Promise((resolve) => setTimeout(resolve, PEOPLE_BATCH_DELAY_MS));
  }
  return results;
}

function tooManyPeopleError(count: number): Error {
  const error = new Error(
    `That selection has ${count.toLocaleString("en-US")} people. Lists are limited to ${MAX_RECIPIENTS.toLocaleString("en-US")} people per send, so pick a smaller list or narrow it in Planning Center.`,
  ) as Error & { status?: number };
  error.status = 400;
  return error;
}

// Members of one or more Planning Center People Lists, read live on every
// preview/send (nothing about lists is stored locally) so a smart list is as
// current as Planning Center's own last refresh of it.
//
// GET /people/v2/lists/{id}/people returns Person resources; emails and
// phone_numbers are requested alongside so a 300-person list is 3 calls, not
// 300. If Planning Center ever leaves the contact details out for someone (no
// emails/phone_numbers relationship on their record), that person is looked
// up individually instead of being reported as having no contact info.
export async function resolveRecipientsFromLists(listIds: string[], accessToken: string): Promise<RawRecipient[]> {
  const people = new Map<string, JsonApiResource>();
  const contacts = new Map<string, JsonApiResource>();
  for (const listId of listIds) {
    const listUrl = `${PEOPLE_BASE}/lists/${encodeURIComponent(listId)}/people?per_page=100&include=emails,phone_numbers`;
    const addPage = (page: any) => {
      for (const person of (Array.isArray(page.data) ? page.data : []) as JsonApiResource[]) people.set(person.id, person);
      for (const item of (Array.isArray(page.included) ? page.included : []) as JsonApiResource[]) contacts.set(`${item.type}:${item.id}`, item);
      if (people.size > MAX_RECIPIENTS) throw tooManyPeopleError(people.size);
    };
    const first = await planningCenterRequest(listUrl, accessToken);
    // Refuse an oversized list on its first page rather than paging through
    // thousands of people to find out.
    const total = Number(first.meta?.total_count);
    if (Number.isFinite(total) && total > MAX_RECIPIENTS) throw tooManyPeopleError(total);
    addPage(first);
    if (Number.isFinite(total)) {
      // The total is known, so read the remaining pages a few at a time.
      const offsets: number[] = [];
      for (let offset = 100; offset < total; offset += 100) offsets.push(offset);
      await Promise.all(Array.from({ length: LIST_PAGE_CONCURRENCY }, async () => {
        for (let offset = offsets.shift(); offset !== undefined; offset = offsets.shift()) {
          addPage(await planningCenterRequest(`${listUrl}&offset=${offset}`, accessToken));
        }
      }));
    } else {
      const visited = new Set<string>();
      let next = nextLink(first);
      while (next && !visited.has(next)) {
        visited.add(next);
        const page = await planningCenterRequest(next, accessToken);
        addPage(page);
        next = nextLink(page);
      }
    }
  }

  const results: RawRecipient[] = [];
  const missingContacts: string[] = [];
  for (const [id, person] of people) {
    const emails = relatedIds(person, "emails");
    const phones = relatedIds(person, "phone_numbers");
    if (!emails || !phones) {
      missingContacts.push(id);
      continue;
    }
    const own = [...emails.map((key) => `Email:${key}`), ...phones.map((key) => `PhoneNumber:${key}`)]
      .map((key) => contacts.get(key))
      .filter((item): item is JsonApiResource => Boolean(item));
    if (own.length < emails.length + phones.length) {
      missingContacts.push(id);
      continue;
    }
    results.push(toRawRecipient(id, person.attributes ?? {}, own));
  }
  if (missingContacts.length > MAX_INDIVIDUAL_LOOKUPS) {
    throw new Error("Planning Center didn't return contact details for this list. Please try again shortly.");
  }
  if (missingContacts.length) results.push(...await fetchContactsByPersonId(missingContacts, accessToken));
  return results;
}

function nextLink(page: any): string | null {
  return typeof page.links?.next === "string" && page.links.next ? page.links.next : null;
}

// One-at-a-time lookups run at about 7 a second; past this it would take
// minutes and means something is wrong with the list response itself.
const MAX_INDIVIDUAL_LOOKUPS = 500;

// Ids in a to-many relationship, or null when the response doesn't include it.
function relatedIds(resource: JsonApiResource, name: string): string[] | null {
  const data = (resource.relationships?.[name] as { data?: unknown } | undefined)?.data;
  if (!Array.isArray(data)) return null;
  return data.map((item) => text((item as { id?: unknown } | null)?.id)).filter(Boolean);
}

router.get("/sources", requireToolAccess("messaging"), async (req, res) => {
  try {
    const accessToken = await getValidPlanningCenterAccessToken(res.locals.dbUser.id);
    let groupsError: string | undefined;
    let listsError: string | undefined;
    const listsRequest = fetchCollection(`${PEOPLE_BASE}/lists?per_page=100&order=name`, accessToken).catch((error) => {
      req.log.warn({ err: error }, "Failed to load Planning Center lists for group broadcast picker");
      listsError = (error as Error & { status?: number }).status === 403
        ? "Planning Center refused access to Lists. Check that your Planning Center account can view Lists in People, then reconnect Church Center."
        : error instanceof Error ? error.message : String(error);
      return { data: [] as JsonApiResource[], included: [] as JsonApiResource[] };
    });
    const groupsRequest = fetchCollection(`${GROUPS_BASE}/groups?per_page=100`, accessToken).catch((error) => {
      req.log.warn({ err: error }, "Failed to load Planning Center groups for group broadcast picker");
      groupsError = (error as Error & { status?: number }).status === 403
        ? "Reconnect Church Center to grant Groups access (the current connection predates it)."
        : error instanceof Error ? error.message : String(error);
      return { data: [] as JsonApiResource[], included: [] as JsonApiResource[] };
    });
    const [groupsCollection, listsCollection] = await Promise.all([groupsRequest, listsRequest]);
    res.json({
      groups: groupsCollection.data.map((group) => ({
        id: group.id,
        name: firstValue(group.attributes ?? {}, "name") || `Group ${group.id}`,
      })),
      groupsError,
      lists: listsCollection.data.map((list) => {
        const attributes = list.attributes ?? {};
        return {
          id: list.id,
          name: firstValue(attributes, "name", "name_or_description") || `List ${list.id}`,
          totalPeople: typeof attributes.total_people === "number" ? attributes.total_people : null,
          refreshedAt: firstValue(attributes, "refreshed_at") || null,
        };
      }),
      listsError,
      maxPeople: MAX_RECIPIENTS,
      standardPeople: STANDARD_RECIPIENTS,
      smsConfigured: isSmsConfigured(),
    });
  } catch (error) {
    sendError(req, res, error, "Failed to load Planning Center groups");
  }
});

router.post("/send", requireToolAccess("messaging"), async (req, res) => {
  try {
    const channel: Channel = req.body?.channel === "email" ? "email" : "sms";
    const message = text(req.body?.message).trim();
    const subject = text(req.body?.subject).trim();
    const requestedSource = req.body?.sourceType;
    const sourceType: SourceType = requestedSource === "csv" || requestedSource === "pco_list" ? requestedSource : "pco_group";
    const dryRun = Boolean(req.body?.dryRun);
    // A dry run is purely "who would this go to" -- let the admin preview a
    // group/CSV selection before they've finished writing the message.
    if (!dryRun) {
      if (!message) {
        res.status(400).json({ error: "A message is required." });
        return;
      }
      if (channel === "email" && !subject) {
        res.status(400).json({ error: "A subject line is required for email." });
        return;
      }
    }

    let raw: RawRecipient[];
    let sourceGroupIds: string[] = [];

    if (sourceType === "pco_group") {
      sourceGroupIds = Array.isArray(req.body?.groupIds)
        ? req.body.groupIds.filter((id: unknown): id is string => typeof id === "string" && id.length > 0)
        : [];
      if (!sourceGroupIds.length) {
        res.status(400).json({ error: "Select at least one group." });
        return;
      }
      const accessToken = await getValidPlanningCenterAccessToken(res.locals.dbUser.id);
      raw = await resolveRecipientsFromGroups(sourceGroupIds, accessToken);
    } else if (sourceType === "pco_list") {
      sourceGroupIds = Array.isArray(req.body?.listIds)
        ? req.body.listIds.filter((id: unknown): id is string => typeof id === "string" && id.length > 0)
        : [];
      if (!sourceGroupIds.length) {
        res.status(400).json({ error: "Select at least one list." });
        return;
      }
      const accessToken = await getValidPlanningCenterAccessToken(res.locals.dbUser.id);
      raw = await resolveRecipientsFromLists(sourceGroupIds, accessToken);
    } else {
      const provided = Array.isArray(req.body?.recipients) ? req.body.recipients : [];
      raw = provided
        .filter((value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null)
        .map((value: Record<string, unknown>) => ({
          name: text(value.name) || text(value.phone) || text(value.email),
          phone: text(value.phone) || null,
          email: text(value.email) || null,
        }));
      if (!raw.length) {
        res.status(400).json({ error: "No recipients were provided." });
        return;
      }
    }

    const resolved = dedupeByContact(normalizeRawRecipients(raw, channel));
    const validRecipients = resolved.filter((recipient) => recipient.valid);
    if (validRecipients.length > MAX_RECIPIENTS) {
      res.status(400).json({ error: `That would go to ${validRecipients.length.toLocaleString("en-US")} people. The limit is ${MAX_RECIPIENTS.toLocaleString("en-US")} per send.` });
      return;
    }

    if (dryRun) {
      let cost: { segments: number; pricePerSegment: number; currency: string; estimatedTotal: number } | null = null;
      if (channel === "sms" && message) {
        const price = await getEstimatedSmsPrice();
        if (price) {
          const segments = countSmsSegments(message);
          cost = {
            segments,
            pricePerSegment: price.pricePerSegment,
            currency: price.currency,
            estimatedTotal: Number((segments * validRecipients.length * price.pricePerSegment).toFixed(4)),
          };
        }
      }
      res.json({
        recipientCount: resolved.length,
        validCount: validRecipients.length,
        invalidCount: resolved.length - validRecipients.length,
        // Only the ones that need attention; a big list would be a megabyte.
        recipients: resolved.filter((recipient) => !recipient.valid).slice(0, 200),
        cost,
      });
      return;
    }

    if (!validRecipients.length) {
      res.status(400).json({ error: `None of the resolved recipients had a usable ${channel === "sms" ? "phone number" : "email address"}.` });
      return;
    }
    if (validRecipients.length > STANDARD_RECIPIENTS && req.body?.confirmLarge !== true) {
      res.status(400).json({ error: `This would go to ${validRecipients.length.toLocaleString("en-US")} people. Confirm the big-event send first.` });
      return;
    }
    if (channel === "sms" && !isSmsConfigured()) {
      res.status(409).json({
        error: "Twilio is not configured yet -- set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and a sender (TWILIO_MESSAGING_SERVICE_SID or TWILIO_FROM_NUMBER) as Worker secrets first.",
      });
      return;
    }

    let estimatedCostUsd: string | null = null;
    if (channel === "sms") {
      const price = await getEstimatedSmsPrice();
      if (price) estimatedCostUsd = (countSmsSegments(message) * validRecipients.length * price.pricePerSegment).toFixed(4);
    }

    // Queue everyone in one transaction, then send in the background.
    const row = await db.transaction(async (tx) => {
      const [broadcast] = await tx.insert(groupBroadcastsTable).values({
        name: text(req.body?.name),
        channel,
        subject: channel === "email" ? subject : null,
        message,
        sourceType,
        sourceGroupIds: JSON.stringify(sourceGroupIds),
        recipientCount: resolved.length,
        skippedCount: resolved.length - validRecipients.length,
        status: "sending",
        estimatedCostUsd,
        sentByUserId: res.locals.dbUser.id,
      }).returning();
      for (let start = 0; start < resolved.length; start += 1_000) {
        await tx.insert(groupBroadcastRecipientsTable).values(resolved.slice(start, start + 1_000).map((recipient) => ({
          broadcastId: broadcast.id,
          name: recipient.name,
          contact: recipient.contact,
          status: recipient.valid ? "pending" : "skipped",
          error: recipient.reason ?? null,
        })));
      }
      return broadcast;
    });
    void runBroadcast(row.id);
    res.status(202).json(toBroadcastJson(row));
  } catch (error) {
    sendError(req, res, error, "Failed to send group broadcast");
  }
});

// Called by the Worker's 15-minute tick while a send is unfinished. Stays
// open while it runs (up to 13 minutes) so the container isn't put to sleep.
router.post("/resume", async (req, res) => {
  if (!isAuthorizedWorkerCall(req)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([resumeBroadcasts(), new Promise((resolve) => { timer = setTimeout(resolve, 13 * 60_000); })]);
    res.json({ ok: true });
  } catch (error) {
    sendError(req, res, error, "Failed to resume broadcasts");
  } finally {
    clearTimeout(timer);
  }
});

router.post("/:id/stop", requireToolAccess("messaging"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || !(await stopBroadcast(id, "Stopped by an admin"))) {
      res.status(409).json({ error: "That send has already finished." });
      return;
    }
    res.json({ stopped: true });
  } catch (error) {
    sendError(req, res, error, "Failed to stop the send");
  }
});

// Who a send went to, problems first.
router.get("/:id/recipients", requireToolAccess("messaging"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      res.status(400).json({ error: "Invalid send." });
      return;
    }
    const rows = await db.select({
      name: groupBroadcastRecipientsTable.name,
      contact: groupBroadcastRecipientsTable.contact,
      status: groupBroadcastRecipientsTable.status,
      error: groupBroadcastRecipientsTable.error,
    }).from(groupBroadcastRecipientsTable)
      .where(eq(groupBroadcastRecipientsTable.broadcastId, id))
      .orderBy(sql`CASE ${groupBroadcastRecipientsTable.status} WHEN 'failed' THEN 0 WHEN 'skipped' THEN 1 ELSE 2 END`, groupBroadcastRecipientsTable.id)
      .limit(500);
    res.json(rows);
  } catch (error) {
    sendError(req, res, error, "Failed to load recipients");
  }
});

router.get("/history", requireToolAccess("messaging"), async (req, res) => {
  try {
    const rows = await db.select().from(groupBroadcastsTable).orderBy(desc(groupBroadcastsTable.sentAt)).limit(50);
    res.json(rows.map(toBroadcastJson));
  } catch (error) {
    sendError(req, res, error, "Failed to load group broadcast history");
  }
});

export default router;
