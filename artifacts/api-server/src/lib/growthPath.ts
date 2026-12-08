// Growth track status (Andrew, 2026-12-08): the living checklist on each
// person's Dashboard -- Thrive, Baptism, Serve Class, Serving, a Transform
// group, TC College, Leadership -- checked off from their Planning Center
// data, with the first unfinished step shown as "what's next".
//
// Not the same thing as the module "Growth Tracks" (growth_tracks table),
// which are training-module sequences. Internally this is "growth path".
//
// Where each step's "done" comes from (people_profiles via the weekly people
// sync, and the engagement sync's attendance rows):
//   thrive      the Thrive field has a value           (field matched by label)
//   baptism     the Baptized? field has a value        (field matched by label)
//   serveClass  the Serve Class field has a value      (field matched by label)
//   serving     Last Served within the engagement serving window (90 days)
//   transform   checked in / attended a tracked Transform item in the last
//               `transformWeeks` weeks (Tool Management > Engagement items)
//   tcCollege   checked in at a tracked TC College item in the last 26 weeks
//   leadership  the admin-picked Leadership field has a value
// Thrive / Serve Class / Last Served / Leadership use the same field choices
// as the engagement score; Baptized? is picked here.
//
// Planning Center is the source of truth, read only through the database's
// synced copy (never called from here). A milestone whose field is blank is
// flagged "not on your profile yet" with a link to update it in Church Center.
//
// Admins pick the order, rename steps, write the "what to do next" text and
// link, and turn steps off (Tool Management > Growth Track). Settings live in
// the settings table under "growth_path_settings" -- no migration.
import { and, eq, gte, or } from "drizzle-orm";
import { db, engagementAttendanceTable, peopleProfilesTable, settingsTable } from "@workspace/db";
import type { SelectedPeopleField } from "./peopleSync";
import {
  parseFieldDate,
  shiftDate,
  TC_COLLEGE_LOOKBACK_WEEKS,
  yesLike,
  type EngagementFieldKeys,
  type TrackedItem,
} from "./engagement";

export const GROWTH_STEP_KEYS = ["thrive", "baptism", "serveClass", "serving", "transform", "tcCollege", "leadership"] as const;
export type GrowthStepKey = typeof GROWTH_STEP_KEYS[number];

export type GrowthStepConfig = {
  key: GrowthStepKey;
  enabled: boolean;
  label: string;
  // Shown under the step while it's the next one: what the person needs to do.
  nextText: string;
  // Optional button on the next step (sign-up form, Church Center page...).
  actionLabel: string;
  actionUrl: string;
};

export type GrowthPathSettings = {
  showOnDashboard: boolean;
  steps: GrowthStepConfig[]; // in display order
  baptizedField: string | null; // null = match a synced field labelled "Baptized"
  transformWeeks: number;
  // Where members update their Planning Center profile (Church Center),
  // linked when a step's field is blank on their profile.
  profileUrl: string;
};

export const DEFAULT_TRANSFORM_WEEKS = 8;
const SETTINGS_KEY = "growth_path_settings";

export const DEFAULT_STEPS: GrowthStepConfig[] = [
  { key: "thrive", enabled: true, label: "Thrive", nextText: "Take Thrive to learn who we are and discover your next steps.", actionLabel: "", actionUrl: "" },
  { key: "baptism", enabled: true, label: "Baptism", nextText: "Take your next step of faith and sign up to be baptized.", actionLabel: "", actionUrl: "" },
  { key: "serveClass", enabled: true, label: "Serve Class", nextText: "Attend Serve Class to find the team that fits you.", actionLabel: "", actionUrl: "" },
  { key: "serving", enabled: true, label: "Serving", nextText: "Serve on a team. This checks off once you've served in the last 90 days.", actionLabel: "", actionUrl: "" },
  { key: "transform", enabled: true, label: "Transform Group", nextText: "Join a Transform group and start attending.", actionLabel: "", actionUrl: "" },
  { key: "tcCollege", enabled: true, label: "TC College", nextText: "Check in at a TC College class.", actionLabel: "", actionUrl: "" },
  { key: "leadership", enabled: true, label: "Leadership", nextText: "Talk with your team leader about stepping into leadership.", actionLabel: "", actionUrl: "" },
];

const clean = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

function safeUrl(value: unknown): string {
  const url = clean(value, 500);
  if (!url) return "";
  if (url.startsWith("/") && !url.startsWith("//")) return url;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : "";
  } catch {
    return "";
  }
}

// ── Pure helpers (unit-tested) ──────────────────────────────────────────────

export function normalizeGrowthSettings(raw: unknown): GrowthPathSettings {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const defaults = new Map(DEFAULT_STEPS.map((step) => [step.key, step]));
  const steps: GrowthStepConfig[] = [];
  const seen = new Set<GrowthStepKey>();
  for (const entry of Array.isArray(source.steps) ? source.steps : []) {
    if (!entry || typeof entry !== "object") continue;
    const step = entry as Record<string, unknown>;
    const key = step.key as GrowthStepKey;
    if (!GROWTH_STEP_KEYS.includes(key) || seen.has(key)) continue;
    seen.add(key);
    const fallback = defaults.get(key)!;
    steps.push({
      key,
      enabled: step.enabled !== false,
      label: clean(step.label, 60) || fallback.label,
      nextText: typeof step.nextText === "string" ? clean(step.nextText, 400) : fallback.nextText,
      actionLabel: clean(step.actionLabel, 40),
      actionUrl: safeUrl(step.actionUrl),
    });
  }
  // Any step missing from saved settings goes at the end, in default order.
  for (const step of DEFAULT_STEPS) if (!seen.has(step.key)) steps.push({ ...step });
  const weeks = Number(source.transformWeeks);
  const field = source.baptizedField;
  return {
    showOnDashboard: source.showOnDashboard !== false,
    steps,
    baptizedField: typeof field === "string" && /^(field|attr):[\w-]{1,40}$/.test(field) ? field : null,
    transformWeeks: Number.isInteger(weeks) && weeks >= 1 && weeks <= 52 ? weeks : DEFAULT_TRANSFORM_WEEKS,
    profileUrl: safeUrl(source.profileUrl),
  };
}

export function resolveBaptizedField(saved: string | null, synced: SelectedPeopleField[]): string | null {
  if (saved && synced.some((field) => field.key === saved)) return saved;
  return synced.find((field) => /bapti/i.test(field.label))?.key ?? null;
}

// Which steps have a data source. A step without one is shown as "not
// tracked yet" and never blocks the steps after it.
export type StepSources = Record<GrowthStepKey, boolean>;

export function stepSources(keys: EngagementFieldKeys, baptizedKey: string | null, items: TrackedItem[]): StepSources {
  return {
    thrive: !!keys.thrive,
    baptism: !!baptizedKey,
    serveClass: !!keys.serveClass,
    serving: !!keys.lastServed,
    transform: items.some((item) => item.role === "transform"),
    tcCollege: items.some((item) => item.role === "tc_college"),
    leadership: !!keys.leadership,
  };
}

export type PersonGrowthFacts = {
  fields: Record<string, unknown> | null;
  transformWeeksAttended: string[]; // week starts
  tcCollegeWeeksAttended: string[];
};

export type GrowthStepStatus = {
  key: GrowthStepKey;
  label: string;
  state: "done" | "next" | "upcoming" | "untracked";
  detail: string | null; // e.g. "Last served Nov 30, 2026"
  // Not done because the Planning Center field is blank (vs. answered "No"
  // or a lapsed date) -- the person may have done it and just not recorded it.
  blankOnProfile: boolean;
  nextText: string | null; // only on the next step
  actionLabel: string | null;
  actionUrl: string | null;
};

export type GrowthStatus = {
  steps: GrowthStepStatus[];
  completed: number;
  total: number; // tracked, enabled steps
  nextKey: GrowthStepKey | null;
  blankCount: number; // tracked steps not done because their field is blank
};

function formatDate(dateOnly: string): string {
  return new Date(`${dateOnly}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

// One person's checklist. The "next" step is the first tracked step in the
// admin's order that isn't done; steps finished out of order still show done.
export function computeGrowthStatus(
  settings: GrowthPathSettings,
  sources: StepSources,
  keys: EngagementFieldKeys,
  baptizedKey: string | null,
  facts: PersonGrowthFacts,
  asOf: string,
  servingWindowDays: number,
): GrowthStatus {
  const get = (key: string | null) => (key && facts.fields ? facts.fields[key] : undefined);
  const lastServed = parseFieldDate(get(keys.lastServed));
  const transformSince = shiftDate(asOf, -7 * settings.transformWeeks);
  const tcSince = shiftDate(asOf, -7 * TC_COLLEGE_LOOKBACK_WEEKS);
  const latest = (weeks: string[], since: string) => weeks.filter((week) => week >= since).sort().at(-1) ?? null;
  const lastTransform = latest(facts.transformWeeksAttended, transformSince);
  const lastTc = latest(facts.tcCollegeWeeksAttended, tcSince);
  const datedField = (key: string | null) => parseFieldDate(get(key));
  const blank = (key: string | null) => {
    const value = get(key);
    if (value === null || value === undefined) return true;
    if (Array.isArray(value)) return value.length === 0;
    return String(value).trim() === "";
  };
  // Only the milestones a person can report themselves. Serving (Last
  // Served, from Services), attendance and Leadership are recorded by staff
  // or systems, so a blank there isn't something to ask them to fix.
  const blankField: Record<GrowthStepKey, boolean> = {
    thrive: blank(keys.thrive),
    baptism: blank(baptizedKey),
    serveClass: blank(keys.serveClass),
    serving: false,
    transform: false,
    tcCollege: false,
    leadership: false,
  };

  const done: Record<GrowthStepKey, boolean> = {
    thrive: yesLike(get(keys.thrive)),
    baptism: yesLike(get(baptizedKey)),
    serveClass: yesLike(get(keys.serveClass)),
    serving: !!lastServed && lastServed >= shiftDate(asOf, -servingWindowDays) && lastServed <= shiftDate(asOf, 1),
    transform: !!lastTransform,
    tcCollege: !!lastTc,
    leadership: yesLike(get(keys.leadership)),
  };
  const detail: Record<GrowthStepKey, string | null> = {
    thrive: datedField(keys.thrive) ? `Completed ${formatDate(datedField(keys.thrive)!)}` : null,
    baptism: datedField(baptizedKey) ? `Baptized ${formatDate(datedField(baptizedKey)!)}` : null,
    serveClass: datedField(keys.serveClass) ? `Completed ${formatDate(datedField(keys.serveClass)!)}` : null,
    serving: lastServed ? `Last served ${formatDate(lastServed)}` : null,
    transform: lastTransform ? `Last attended the week of ${formatDate(lastTransform)}` : null,
    tcCollege: lastTc ? `Last checked in the week of ${formatDate(lastTc)}` : null,
    leadership: null,
  };

  let nextKey: GrowthStepKey | null = null;
  const steps: GrowthStepStatus[] = [];
  let completed = 0;
  let total = 0;
  let blankCount = 0;
  for (const step of settings.steps) {
    if (!step.enabled) continue;
    if (!sources[step.key]) {
      steps.push({ key: step.key, label: step.label, state: "untracked", detail: null, blankOnProfile: false, nextText: null, actionLabel: null, actionUrl: null });
      continue;
    }
    total += 1;
    const isDone = done[step.key];
    if (isDone) completed += 1;
    const isNext = !isDone && nextKey === null;
    if (isNext) nextKey = step.key;
    const blankOnProfile = !isDone && blankField[step.key];
    if (blankOnProfile) blankCount += 1;
    steps.push({
      key: step.key,
      label: step.label,
      state: isDone ? "done" : isNext ? "next" : "upcoming",
      // A lapsed step (served before, but not lately) still shows its date.
      detail: detail[step.key],
      blankOnProfile,
      nextText: isNext ? step.nextText || null : null,
      actionLabel: isNext && step.actionUrl ? step.actionLabel || "Take this step" : null,
      actionUrl: isNext && step.actionUrl ? step.actionUrl : null,
    });
  }
  return { steps, completed, total, nextKey, blankCount };
}

// ── Settings ────────────────────────────────────────────────────────────────

export async function readGrowthSettings(): Promise<GrowthPathSettings> {
  const rows = await db.select().from(settingsTable).where(eq(settingsTable.key, SETTINGS_KEY)).limit(1);
  try {
    return normalizeGrowthSettings(rows[0] ? JSON.parse(rows[0].value) : {});
  } catch {
    return normalizeGrowthSettings({});
  }
}

export async function writeGrowthSettings(settings: GrowthPathSettings): Promise<void> {
  const value = JSON.stringify(settings);
  await db.insert(settingsTable).values({ key: SETTINGS_KEY, value })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value } });
}

// ── Loading one person's facts ──────────────────────────────────────────────

async function weeksAttended(personId: string, items: TrackedItem[], since: string): Promise<string[]> {
  if (!items.length) return [];
  const rows = await db.select({ weekStart: engagementAttendanceTable.weekStart })
    .from(engagementAttendanceTable)
    .where(and(
      eq(engagementAttendanceTable.personId, personId),
      gte(engagementAttendanceTable.weekStart, since),
      or(...items.map((item) => and(eq(engagementAttendanceTable.itemKind, item.kind), eq(engagementAttendanceTable.itemId, item.id)))),
    ));
  return rows.map((row) => String(row.weekStart));
}

export type LoadedPerson = { facts: PersonGrowthFacts; syncedAt: Date | null; found: boolean };

export async function loadPersonGrowthFacts(personId: string, items: TrackedItem[], transformWeeks: number, asOf: string): Promise<LoadedPerson> {
  const [profile] = await db.select({ fields: peopleProfilesTable.fields, syncedAt: peopleProfilesTable.syncedAt, removedAt: peopleProfilesTable.removedAt })
    .from(peopleProfilesTable)
    .where(eq(peopleProfilesTable.personId, personId))
    .limit(1);
  const [transformWeeksAttended, tcCollegeWeeksAttended] = await Promise.all([
    weeksAttended(personId, items.filter((item) => item.role === "transform"), shiftDate(asOf, -7 * transformWeeks)),
    weeksAttended(personId, items.filter((item) => item.role === "tc_college"), shiftDate(asOf, -7 * TC_COLLEGE_LOOKBACK_WEEKS)),
  ]);
  return {
    facts: { fields: profile && !profile.removedAt ? profile.fields : null, transformWeeksAttended, tcCollegeWeeksAttended },
    syncedAt: profile?.syncedAt ?? null,
    found: !!profile && !profile.removedAt,
  };
}
