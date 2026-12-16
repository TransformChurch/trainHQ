// Background sender for Messaging broadcasts (2026-12-16).
//
// POST /api/group-broadcasts/send writes one group_broadcast_recipients row
// per person and returns; this works through the "pending" rows. Everything
// that matters is in the database, so a restart or deploy mid-send resumes
// where it stopped:
//   pending -> sending (claimed, just before the provider call) -> sent/failed
// A claim is atomic (FOR UPDATE SKIP LOCKED), so two copies of the API never
// send to the same person. If the process dies between the provider call and
// saving the result, nobody can know whether that message went out; those few
// rows are marked failed with a note instead of risking a second message.
//
// What restarts an unfinished send: API startup, and the Worker's 15-minute
// tick, which reads BROADCAST_ACTIVE_KEY from R2 and calls
// POST /api/group-broadcasts/resume (that open request also keeps the
// container from going to sleep while nobody has the page open).
import { db, groupBroadcastsTable } from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { logger } from "./logger";
import { sendIndividualEmails } from "./email";
import { sendSms } from "./sms";
import { BROADCAST_ACTIVE_KEY } from "./jobSchedule";

const SMS_BATCH = 24;
const SMS_CONCURRENCY = 8;
const EMAIL_BATCH = 100;
const STALE_CLAIM_MINUTES = 5;
// If nothing at all has gone out after this many failures, the problem is the
// setup (bad credentials, unregistered number), not the recipients: stop.
const ALL_FAILED_STOP = 24;

type Claimed = { id: number; contact: string };
type Outcome = { sent: boolean; error?: string };
export type BroadcastSenders = {
  sms: (to: string, body: string) => Promise<Outcome & { rateLimited?: boolean }>;
  email: (to: string[], subject: string, html: string) => Promise<Outcome[]>;
};

const realSenders: BroadcastSenders = {
  sms: (to, body) => sendSms({ to, body }),
  email: (to, subject, html) => sendIndividualEmails({ to, subject, html }),
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const running = new Map<number, Promise<void>>();

// Starts (or joins) the background run for a broadcast.
export function runBroadcast(id: number, senders: BroadcastSenders = realSenders): Promise<void> {
  const existing = running.get(id);
  if (existing) return existing;
  const run = processBroadcast(id, senders)
    .catch((error) => logger.error({ err: error, broadcastId: id }, "Broadcast send stopped early; it will resume"))
    .finally(async () => {
      running.delete(id);
      await publishActiveFlag();
    });
  running.set(id, run);
  return run;
}

// Picks up every unfinished broadcast. Resolves when they are all done.
export async function resumeBroadcasts(): Promise<number> {
  const rows = await db.select({ id: groupBroadcastsTable.id }).from(groupBroadcastsTable)
    .where(eq(groupBroadcastsTable.status, "sending"));
  await Promise.all(rows.map((row) => runBroadcast(row.id)));
  if (!rows.length) await publishActiveFlag();
  return rows.length;
}

// Tells the Worker whether to wake the API for an unfinished send.
export async function publishActiveFlag(): Promise<void> {
  if (process.env.STORAGE_BACKEND !== "r2") return;
  try {
    const rows = await db.select({ id: groupBroadcastsTable.id }).from(groupBroadcastsTable)
      .where(eq(groupBroadcastsTable.status, "sending")).limit(1);
    const host = process.env.STORAGE_R2_HOST || "objects.internal";
    const response = await fetch(`http://${host}/${BROADCAST_ACTIVE_KEY.split("/").map(encodeURIComponent).join("/")}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ active: rows.length > 0 }),
    });
    if (!response.ok) throw new Error(`Storage returned ${response.status}`);
  } catch (error) {
    logger.error({ err: error }, "Could not publish the broadcast flag");
  }
}

// Stops a send: nobody still waiting is messaged. Messages already handed to
// Twilio/Resend can't be recalled. Returns false if it wasn't sending.
export async function stopBroadcast(id: number, detail: string): Promise<boolean> {
  const stopped = await db.execute(sql`
    UPDATE group_broadcasts SET status = 'stopped', status_detail = ${detail}, finished_at = now()
    WHERE id = ${id} AND status = 'sending' RETURNING id`);
  if (!stopped.rows.length) return false;
  await db.execute(sql`
    UPDATE group_broadcast_recipients SET status = 'skipped', error = 'Stopped before sending'
    WHERE broadcast_id = ${id} AND status = 'pending'`);
  await recount(id);
  return true;
}

async function recount(id: number): Promise<{ sent: number; failed: number; unfinished: number }> {
  const result = await db.execute(sql`
    SELECT count(*) FILTER (WHERE status = 'sent')::int AS sent,
           count(*) FILTER (WHERE status = 'failed')::int AS failed,
           count(*) FILTER (WHERE status = 'skipped')::int AS skipped,
           count(*) FILTER (WHERE status IN ('pending', 'sending'))::int AS unfinished
    FROM group_broadcast_recipients WHERE broadcast_id = ${id}`);
  const counts = result.rows[0] as { sent: number; failed: number; skipped: number; unfinished: number };
  await db.update(groupBroadcastsTable)
    .set({ successCount: counts.sent, failureCount: counts.failed, skippedCount: counts.skipped })
    .where(eq(groupBroadcastsTable.id, id));
  return counts;
}

async function claim(id: number, size: number): Promise<Claimed[]> {
  // The broadcast row is checked in the same statement, so a stopped send
  // can't hand out more work.
  const result = await db.execute(sql`
    UPDATE group_broadcast_recipients SET status = 'sending', claimed_at = now()
    WHERE id IN (
      SELECT r.id FROM group_broadcast_recipients r
      JOIN group_broadcasts b ON b.id = r.broadcast_id AND b.status = 'sending'
      WHERE r.broadcast_id = ${id} AND r.status = 'pending'
      ORDER BY r.id LIMIT ${size} FOR UPDATE OF r SKIP LOCKED
    ) RETURNING id, contact`);
  return result.rows as Claimed[];
}

async function saveOutcomes(claimed: Claimed[], outcomes: Outcome[]): Promise<void> {
  const values = JSON.stringify(claimed.map((row, index) => ({
    id: row.id,
    status: outcomes[index].sent ? "sent" : "failed",
    error: outcomes[index].error?.slice(0, 500) ?? null,
  })));
  for (let attempt = 0; ; attempt += 1) {
    try {
      await db.execute(sql`
        UPDATE group_broadcast_recipients r SET status = v.status, error = v.error
        FROM jsonb_to_recordset(${values}::jsonb) AS v(id int, status text, error text)
        WHERE r.id = v.id`);
      return;
    } catch (error) {
      if (attempt >= 4) throw error;
      await sleep(1_000 * 2 ** attempt);
    }
  }
}

async function smsWithRetry(senders: BroadcastSenders, to: string, body: string): Promise<Outcome> {
  for (let attempt = 0; ; attempt += 1) {
    const outcome = await senders.sms(to, body);
    // Only a 429 is retried: Twilio definitely didn't take the message.
    if (!outcome.rateLimited || attempt >= 5) return outcome;
    await sleep(500 * 2 ** attempt + Math.random() * 500);
  }
}

async function sendBatch(
  broadcast: { channel: string; message: string; subject: string | null },
  claimed: Claimed[],
  senders: BroadcastSenders,
): Promise<Outcome[]> {
  if (broadcast.channel === "email") {
    return senders.email(claimed.map((row) => row.contact), broadcast.subject ?? "", broadcast.message.replace(/\n/g, "<br>"));
  }
  const outcomes: Outcome[] = new Array(claimed.length);
  let next = 0;
  await Promise.all(Array.from({ length: SMS_CONCURRENCY }, async () => {
    while (next < claimed.length) {
      const index = next;
      next += 1;
      outcomes[index] = await smsWithRetry(senders, claimed[index].contact, broadcast.message);
    }
  }));
  return outcomes;
}

async function processBroadcast(id: number, senders: BroadcastSenders): Promise<void> {
  const [broadcast] = await db.select().from(groupBroadcastsTable).where(eq(groupBroadcastsTable.id, id)).limit(1);
  if (!broadcast || broadcast.status !== "sending") return;
  await publishActiveFlag();

  for (;;) {
    const claimed = await claim(id, broadcast.channel === "email" ? EMAIL_BATCH : SMS_BATCH);
    if (!claimed.length) {
      await db.execute(sql`
        UPDATE group_broadcast_recipients
        SET status = 'failed', error = 'Interrupted while sending; this message may or may not have gone out'
        WHERE broadcast_id = ${id} AND status = 'sending'
          AND claimed_at < now() - make_interval(mins => ${STALE_CLAIM_MINUTES})`);
      const counts = await recount(id);
      if (counts.unfinished > 0) {
        // Still claimed by another copy of the API (or one that just died).
        const [current] = await db.select({ status: groupBroadcastsTable.status }).from(groupBroadcastsTable).where(eq(groupBroadcastsTable.id, id));
        if (current?.status !== "sending") return;
        await sleep(5_000);
        continue;
      }
      await db.execute(sql`UPDATE group_broadcasts SET status = 'done', finished_at = now() WHERE id = ${id} AND status = 'sending'`);
      return;
    }

    const outcomes = await sendBatch(broadcast, claimed, senders);
    await saveOutcomes(claimed, outcomes);
    const counts = await recount(id);
    if (counts.sent === 0 && counts.failed >= ALL_FAILED_STOP && counts.unfinished > 0) {
      const reason = outcomes.find((outcome) => outcome.error)?.error ?? "Unknown error";
      await stopBroadcast(id, `Stopped automatically: the first ${counts.failed} all failed. ${reason}`.slice(0, 500));
      return;
    }
  }
}
