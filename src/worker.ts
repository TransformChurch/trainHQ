// Cloudflare Worker entry point for the Transform Church API.
//
// This Worker is deliberately thin: it forwards every incoming request to
// the containerized Node/Express app (see ./Dockerfile and
// artifacts/api-server). The one piece of real logic here is the
// `outboundByHost` handler below -- containers do not get direct access to
// Workers bindings like R2, so the container's `objectStorage.ts` (in
// "r2" mode) makes plain HTTP requests to the virtual host
// "objects.internal", and this handler is what actually resolves those
// requests against the real R2 bucket binding.
//
// See: https://developers.cloudflare.com/containers/configuration/workers-connections/
import { Container, ContainerProxy } from "@cloudflare/containers";
import {
  BROADCAST_ACTIVE_KEY,
  BROADCAST_RESUME_PATH,
  DEFAULT_PULSE_SEND_TIMES,
  dueJobs,
  FIXED_JOB_TIMES,
  PULSE_SCHEDULE_KEY,
  sendTimeKey,
  WEEKLY_PULSE_PATH,
} from "../artifacts/api-server/src/lib/jobSchedule";
import { preflightResponse } from "../artifacts/api-server/src/lib/preflight";

// Required by Cloudflare: outbound interception (this Worker's
// `outboundByHost` handler below, which bridges the container's
// object-storage calls to R2) only works if `ContainerProxy` is exported
// from the Worker entrypoint. See:
// https://developers.cloudflare.com/containers/configuration/outbound-traffic/
export { ContainerProxy };
import { env as ambientEnv } from "cloudflare:workers";

export interface Env {
  API_CONTAINER: DurableObjectNamespace<TransformChurchContainer>;
  STORAGE_BUCKET: R2Bucket;
  NODE_ENV: string;
  PCO_REDIRECT_URI: string;
  LOG_LEVEL?: string;
  CORS_ALLOWED_ORIGINS?: string;
  SITE_URL?: string;
  CORS_ALLOW_CREDENTIALS?: string;
  FRAME_ANCESTORS?: string;
  PUBLIC_API_URL?: string;
  // Secrets -- set with `wrangler secret put <NAME>`, never committed here.
  DATABASE_URL: string;
  AUTH_JWT_SECRET: string;
  SESSION_SECRET: string;
  STORAGE_SIGNING_SECRET: string;
  PCO_CLIENT_ID?: string;
  PCO_CLIENT_SECRET?: string;
  PCO_MODULE_FIELD_DEFINITION_MAP?: string;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  GOOGLE_API_KEY?: string;
  // Messaging (texts). See wrangler.toml's secrets list.
  TWILIO_ACCOUNT_SID?: string;
  TWILIO_AUTH_TOKEN?: string;
  TWILIO_MESSAGING_SERVICE_SID?: string;
  TWILIO_FROM_NUMBER?: string;
  // Google Cloud service-account JSON key (one line), used only by the Wiki
  // Drive sync (lib/googleServiceAccount.ts / lib/wikiDriveSync.ts) to read
  // the staff Drive folder -- unrelated to GOOGLE_API_KEY above, which is a
  // separate, simpler Drive integration (Documents' "Import folder", for
  // publicly-shared folders only). Share the Wiki's source folder with this
  // service account's `client_email` for the sync to see it.
  GOOGLE_SERVICE_ACCOUNT_KEY?: string;
  // Bootstrap-only -- set until the first admin signs in, then unset.
  INITIAL_ADMIN_EMAIL?: string;
  INITIAL_ADMIN_EXTERNAL_USER_ID?: string;
  // Shared secret between this Worker's scheduled() handler (below) and
  // routes/weeklyPulse.ts's POST /api/weekly-pulse/run-scheduled -- see the
  // comment on that route for why a secret is needed at all (the container
  // has no way to otherwise tell a legitimate Cron-triggered call apart from
  // an arbitrary public request to the same path). Set with
  // `wrangler secret put WEEKLY_PULSE_RUN_SECRET`.
  WEEKLY_PULSE_RUN_SECRET?: string;
  // Same pattern as WEEKLY_PULSE_RUN_SECRET above, for the Wiki Drive sync's
  // POST /api/admin/wiki-drive-sync/run-scheduled. Set with
  // `wrangler secret put WIKI_DRIVE_SYNC_RUN_SECRET`.
  WIKI_DRIVE_SYNC_RUN_SECRET?: string;
  // Onboarding chats (email() below). Optional: a verified Email Routing
  // destination address that gets a copy of every email that reaches a
  // chat, as a safety net while the feature is new.
  ONBOARDING_BACKUP_FORWARD?: string;
  // Domain of the chat addresses; defaults to transformchurch.app.
  ONBOARDING_EMAIL_DOMAIN?: string;
  // Optional: lets the Onboarding alert email include a short AI summary
  // (Claude Haiku) of the questions asked and a suggested next step.
  ANTHROPIC_API_KEY?: string;
}

// `cloudflare:workers`'s `env` export is typed against the ambient `Env`
// interface that `wrangler types` generates into worker-configuration.d.ts
// from your wrangler.toml bindings. That file doesn't exist until someone
// runs `wrangler types` once against a real account, so we cast here
// rather than depend on it -- at runtime this is still the real bound env
// object with every var/secret below present.
const env = ambientEnv as unknown as Env;

// One Cron Trigger ("*/15 * * * *" in wrangler.toml) drives every automatic
// job. Each tick works out the current US Eastern time and runs whatever is
// due then -- fixed job times and the Weekly Pulse's admin-chosen send times
// both live in artifacts/api-server/src/lib/jobSchedule.ts (2026-10-18).
// The API container is only woken when something is actually due.
const SCHEDULER_CRON = "*/15 * * * *";

export class TransformChurchContainer extends Container<Env> {
  defaultPort = 3000;
  // Scale-to-zero after 10 minutes idle, matching the Workers Paid Containers
  // allowance model (you only pay while it's actually running).
  sleepAfter = "10m";

  // Class-field envVars must be synchronous, so only plain vars/secrets go
  // here (per Cloudflare's docs) -- KV/Secret Store values would need the
  // async startAndWaitForPorts() path instead, which this app doesn't need.
  envVars = {
    NODE_ENV: env.NODE_ENV,
    PORT: "3000",
    // Explicit, matching the Dockerfile's runtime-stage
    // `ENV PATH="/app/.venv/bin:${PATH}"`. Without this key here, whatever
    // Cloudflare Containers does with an unlisted PATH when envVars is set
    // is undocumented -- see the 2026-10-01 comment on runPython() in
    // reports.ts for the "spawn python3 ENOENT" this was found fixing.
    // That spawn call no longer depends on PATH at all now, but this stays
    // as defense in depth for anything else in the container that does.
    PATH: "/app/.venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    LOG_LEVEL: env.LOG_LEVEL ?? "info",
    STORAGE_BACKEND: "r2",
    STORAGE_R2_HOST: "objects.internal",
    DATABASE_URL: env.DATABASE_URL,
    AUTH_JWT_SECRET: env.AUTH_JWT_SECRET,
    SESSION_SECRET: env.SESSION_SECRET,
    STORAGE_SIGNING_SECRET: env.STORAGE_SIGNING_SECRET,
    PCO_CLIENT_ID: env.PCO_CLIENT_ID ?? "",
    PCO_CLIENT_SECRET: env.PCO_CLIENT_SECRET ?? "",
    PCO_REDIRECT_URI: env.PCO_REDIRECT_URI,
    PCO_MODULE_FIELD_DEFINITION_MAP: env.PCO_MODULE_FIELD_DEFINITION_MAP ?? "",
    RESEND_API_KEY: env.RESEND_API_KEY ?? "",
    EMAIL_FROM: env.EMAIL_FROM ?? "",
    GOOGLE_API_KEY: env.GOOGLE_API_KEY ?? "",
    TWILIO_ACCOUNT_SID: env.TWILIO_ACCOUNT_SID ?? "",
    TWILIO_AUTH_TOKEN: env.TWILIO_AUTH_TOKEN ?? "",
    TWILIO_MESSAGING_SERVICE_SID: env.TWILIO_MESSAGING_SERVICE_SID ?? "",
    TWILIO_FROM_NUMBER: env.TWILIO_FROM_NUMBER ?? "",
    GOOGLE_SERVICE_ACCOUNT_KEY: env.GOOGLE_SERVICE_ACCOUNT_KEY ?? "",
    // CORS defaults match the app's own safe-by-default behavior: blank
    // origins means same-origin only, credentials off, framing self-only.
    CORS_ALLOWED_ORIGINS: env.CORS_ALLOWED_ORIGINS ?? "",
    SITE_URL: env.SITE_URL ?? "",
    CORS_ALLOW_CREDENTIALS: env.CORS_ALLOW_CREDENTIALS ?? "false",
    FRAME_ANCESTORS: env.FRAME_ANCESTORS ?? "'self'",
    PUBLIC_API_URL: env.PUBLIC_API_URL ?? "",
    // Bootstrap-only: set these as Worker secrets for the first deploy, then
    // remove them (via `wrangler secret delete` or the dashboard) once the
    // first administrator has signed in.
    INITIAL_ADMIN_EMAIL: env.INITIAL_ADMIN_EMAIL ?? "",
    INITIAL_ADMIN_EXTERNAL_USER_ID: env.INITIAL_ADMIN_EXTERNAL_USER_ID ?? "",
    WEEKLY_PULSE_RUN_SECRET: env.WEEKLY_PULSE_RUN_SECRET ?? "",
    WIKI_DRIVE_SYNC_RUN_SECRET: env.WIKI_DRIVE_SYNC_RUN_SECRET ?? "",
    ONBOARDING_EMAIL_DOMAIN: env.ONBOARDING_EMAIL_DOMAIN ?? "",
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY ?? "",
  };

  // Bridges the container's plain-HTTP object-storage calls to the real R2
  // binding. Mirrors the read/write surface objectStorage.ts needs: HEAD
  // (existence + metadata), GET (download), PUT (upload, with content-type
  // and custom metadata carried in headers), DELETE.
  //
  // 2026-10-01: this MUST be a `static { ... }` initializer block that
  // *assigns* to `TransformChurchContainer.outboundByHost`, not a
  // `static outboundByHost = { ... }` class field (which is what this was
  // before this fix, and what Cloudflare's own README example shows).
  // `@cloudflare/containers`' `Container` base class exposes `outboundByHost`
  // as a static accessor pair (`static get/set outboundByHost`) whose setter
  // is what actually records the handler, keyed by class name, in an
  // internal registry that `ContainerProxy.fetch()` reads from at request
  // time. A `static outboundByHost = {...}` *class field* of the same name
  // does not go through that inherited setter at all: per the ECMAScript
  // class-fields spec, field initializers use [[DefineOwnProperty]], which
  // creates a new own property directly and never walks the prototype chain
  // to an inherited accessor -- confirmed with a minimal reproduction in
  // plain Node 22, no TypeScript/bundler involved. So the setter silently
  // never ran, the registry stayed empty for this class, and every request
  // to "objects.internal" fell through past the (absent) handler to a literal
  // outbound fetch() to that nonexistent host, which fails -- surfacing in
  // objectStorage.ts as "Storage backend returned 530" (visibly on GETs,
  // which check response.ok; silently on the PUT in saveObjectEntityBuffer(),
  // which doesn't -- so report "generation" appeared to succeed with nothing
  // ever actually written to R2). The R2 bucket's lifetime stats (0 bytes,
  // 0 Class A/write operations ever recorded) confirm no object had EVER
  // round-tripped through this bridge since it was introduced (784f6f2,
  // 2026-09-30). Using a static initializer block instead performs a plain
  // assignment, which does invoke the inherited setter correctly.
  static {
    TransformChurchContainer.outboundByHost = {
      "objects.internal": async (request: Request, env: Env): Promise<Response> => {
        const url = new URL(request.url);
        const key = decodeURIComponent(url.pathname.slice(1));
        if (!key) return new Response("Missing object key", { status: 400 });

        if (request.method === "HEAD" || request.method === "GET") {
          const object = await env.STORAGE_BUCKET.get(key);
          if (!object) return new Response(null, { status: 404 });
          const headers = new Headers();
          if (object.httpMetadata?.contentType) headers.set("content-type", object.httpMetadata.contentType);
          headers.set("content-length", String(object.size));
          headers.set("etag", object.httpEtag);
          headers.set("x-object-custom-metadata", JSON.stringify(object.customMetadata ?? {}));
          return new Response(request.method === "HEAD" ? null : object.body, { headers });
        }

        if (request.method === "PUT") {
          const contentType = request.headers.get("content-type") ?? undefined;
          const customMetadataHeader = request.headers.get("x-object-custom-metadata");
          let customMetadata: Record<string, string> | undefined;
          if (customMetadataHeader) {
            try { customMetadata = JSON.parse(customMetadataHeader); } catch { customMetadata = undefined; }
          }
          await env.STORAGE_BUCKET.put(key, request.body, {
            httpMetadata: contentType ? { contentType } : undefined,
            customMetadata,
          });
          return new Response(null, { status: 204 });
        }

        if (request.method === "DELETE") {
          await env.STORAGE_BUCKET.delete(key);
          return new Response(null, { status: 204 });
        }

        return new Response("Method not allowed", { status: 405 });
      },
    };
  }
}

// The one API container. Its Durable Object lives wherever it was first
// created and never moves, and the original ("primary") was created far from
// the database. A location hint only counts on first creation, so moving it
// took a new name (2026-12-30). To move again, change both.
const API_INSTANCE = "primary-enam";
function apiContainer(workerEnv: Env) {
  return workerEnv.API_CONTAINER.get(workerEnv.API_CONTAINER.idFromName(API_INSTANCE), { locationHint: "enam" });
}

// The Weekly Pulse send times the API published to R2 (see
// routes/weeklyPulse.ts publishPulseSchedule). Missing or unreadable file ->
// the original Monday 7:00 AM behavior.
async function readPulseSlots(workerEnv: Env): Promise<string[]> {
  try {
    const object = await workerEnv.STORAGE_BUCKET.get(PULSE_SCHEDULE_KEY);
    if (!object) return DEFAULT_PULSE_SEND_TIMES.map(sendTimeKey);
    const parsed = JSON.parse(await object.text()) as { slots?: unknown };
    return Array.isArray(parsed.slots) ? parsed.slots.filter((slot): slot is string => typeof slot === "string") : [];
  } catch (error) {
    console.error(`Could not read the Weekly Pulse schedule: ${error instanceof Error ? error.message : String(error)}`);
    return DEFAULT_PULSE_SEND_TIMES.map(sendTimeKey);
  }
}

// Is a Messaging send unfinished? (flag written by lib/broadcastSender.ts)
async function broadcastActive(workerEnv: Env): Promise<boolean> {
  try {
    const object = await workerEnv.STORAGE_BUCKET.get(BROADCAST_ACTIVE_KEY);
    return object ? (JSON.parse(await object.text()) as { active?: unknown }).active === true : false;
  } catch (error) {
    console.error(`Could not read the broadcast flag: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function callContainer(workerEnv: Env, path: string, secret: string, label: string, extraHeaders: Record<string, string> = {}) {
  const request = new Request(`https://internal${path}`, {
    method: "POST",
    headers: { "x-internal-secret": secret, ...extraHeaders },
  });
  const response = await apiContainer(workerEnv).fetch(request);
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    console.error(`${label} failed: ${response.status} ${body.slice(0, 500)}`);
  }
}

// ---------------------------------------------------------------------------
// Onboarding chats: incoming email (2026-12-23)
//
// Email Routing hands every email for a chat address to email() below. The
// untouched email is saved to R2 first, so nothing is lost if the API is
// down; then it is posted to the API, which files it into a chat
// (routes/onboarding.ts). If the API can't be reached, a small "pending"
// note is left in R2 and the 15-minute tick tries again.
const ONBOARDING_INBOUND_PATH = "/api/onboarding/inbound";
const ONBOARDING_RAW_PREFIX = "onboarding-inbox/raw/";
const ONBOARDING_PENDING_PREFIX = "onboarding-inbox/pending/";

interface PendingInbound { rawKey: string; to: string; from: string; attempts: number }

// Returns the API's HTTP status, or 0 when it couldn't be reached.
async function postInbound(workerEnv: Env, raw: ArrayBuffer, pending: Omit<PendingInbound, "attempts">): Promise<number> {
  try {
    const response = await apiContainer(workerEnv).fetch(new Request(`https://internal${ONBOARDING_INBOUND_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "message/rfc822",
        "x-internal-secret": workerEnv.WEEKLY_PULSE_RUN_SECRET ?? "",
        "x-envelope-to": pending.to,
        "x-envelope-from": pending.from,
        "x-raw-key": pending.rawKey,
      },
      body: raw,
    }));
    if (!response.ok && response.status !== 404) {
      console.error(`Onboarding email not filed: ${response.status} ${(await response.text().catch(() => "")).slice(0, 300)}`);
    }
    return response.status;
  } catch (error) {
    console.error(`Onboarding email not filed: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

async function receiveOnboardingEmail(message: ForwardableEmailMessage, workerEnv: Env): Promise<void> {
  const raw = await new Response(message.raw).arrayBuffer();
  const id = crypto.randomUUID();
  const rawKey = `${ONBOARDING_RAW_PREFIX}${new Date().toISOString().slice(0, 10)}/${id}.eml`;
  await workerEnv.STORAGE_BUCKET.put(rawKey, raw, {
    httpMetadata: { contentType: "message/rfc822" },
    customMetadata: { to: message.to, from: message.from },
  });
  const status = await postInbound(workerEnv, raw, { rawKey, to: message.to, from: message.from });
  if (status === 404) {
    // No chat uses this address: refuse it so the sender gets a bounce.
    await workerEnv.STORAGE_BUCKET.delete(rawKey);
    message.setReject("There is no Transform Church inbox at this address.");
    return;
  }
  if (status < 200 || status >= 300) {
    const note: PendingInbound = { rawKey, to: message.to, from: message.from, attempts: 1 };
    await workerEnv.STORAGE_BUCKET.put(`${ONBOARDING_PENDING_PREFIX}${id}.json`, JSON.stringify(note));
  }
  const backup = workerEnv.ONBOARDING_BACKUP_FORWARD?.trim();
  if (backup) {
    try {
      await message.forward(backup);
    } catch (error) {
      console.error(`Onboarding backup forward failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

// Retries emails the API couldn't take when they arrived. Gives up on one
// after a day of tries (96 ticks); its raw copy stays in R2 either way.
async function retryPendingInbound(workerEnv: Env): Promise<void> {
  const listing = await workerEnv.STORAGE_BUCKET.list({ prefix: ONBOARDING_PENDING_PREFIX, limit: 25 });
  for (const object of listing.objects) {
    try {
      const noteObject = await workerEnv.STORAGE_BUCKET.get(object.key);
      if (!noteObject) continue;
      const note = JSON.parse(await noteObject.text()) as PendingInbound;
      const rawObject = await workerEnv.STORAGE_BUCKET.get(note.rawKey);
      const status = rawObject ? await postInbound(workerEnv, await rawObject.arrayBuffer(), note) : 410;
      if ((status >= 200 && status < 300) || status === 404 || status === 410 || note.attempts + 1 >= 96) {
        await workerEnv.STORAGE_BUCKET.delete(object.key);
        if (status === 0 || status >= 500) console.error(`Onboarding email ${note.rawKey} was never filed; it is still saved in R2.`);
      } else {
        await workerEnv.STORAGE_BUCKET.put(object.key, JSON.stringify({ ...note, attempts: note.attempts + 1 }));
      }
    } catch (error) {
      console.error(`Onboarding retry failed for ${object.key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function runDueJobs(instant: Date, workerEnv: Env): Promise<void> {
  const { fixed, pulseSlot } = dueJobs(instant, await readPulseSlots(workerEnv));
  const calls: Promise<void>[] = fixed.map((id) => {
    const job = FIXED_JOB_TIMES[id];
    const secret = job.secret === "wiki" ? workerEnv.WIKI_DRIVE_SYNC_RUN_SECRET ?? "" : workerEnv.WEEKLY_PULSE_RUN_SECRET ?? "";
    return callContainer(workerEnv, job.path, secret, id);
  });
  if (pulseSlot) {
    // The slot tells the API which Pulses to send (those with this send time).
    calls.push(callContainer(workerEnv, WEEKLY_PULSE_PATH, workerEnv.WEEKLY_PULSE_RUN_SECRET ?? "", "weekly_pulse", { "x-pulse-slot": pulseSlot }));
  }
  if (await broadcastActive(workerEnv)) {
    calls.push(callContainer(workerEnv, BROADCAST_RESUME_PATH, workerEnv.WEEKLY_PULSE_RUN_SECRET ?? "", "broadcast_resume"));
  }
  calls.push(retryPendingInbound(workerEnv));
  await Promise.all(calls);
}

export default {
  async fetch(request: Request, workerEnv: Env): Promise<Response> {
    // Single named instance for now -- this app is stateless (JWT auth, no
    // in-memory session state) so this is purely a "one running copy"
    // choice, not a correctness requirement. Bump max_instances in
    // wrangler.toml and route with getRandom() instead if traffic grows
    // enough to want more than one container running concurrently.
    return preflightResponse(request, workerEnv) ?? apiContainer(workerEnv).fetch(request);
  },

  // Fires every 15 minutes (SCHEDULER_CRON). See lib/jobSchedule.ts for
  // the Eastern-time schedule. Each due job is the same internal call a
  // manual "run now" in the admin UI would make, authenticated with a shared
  // secret instead of an admin's JWT (see the /run-scheduled routes).
  async scheduled(controller: ScheduledController, workerEnv: Env, ctx: ExecutionContext): Promise<void> {
    if (controller.cron !== SCHEDULER_CRON) return;
    ctx.waitUntil(runDueJobs(new Date(controller.scheduledTime), workerEnv));
  },

  // Email Routing: point the chat addresses (or a catch-all) at this Worker.
  async email(message: ForwardableEmailMessage, workerEnv: Env): Promise<void> {
    await receiveOnboardingEmail(message, workerEnv);
  },
};
