// Pulling only the check-ins a job needs (2026-12-30).
//
// Planning Center can list an event's check-ins two ways: all of them, or one
// session (event period) at a time. Reports and the Weekly Pulse used to
// download an event's whole history -- 380 pages for the largest event -- to
// count a handful of weeks. These helpers read just the wanted sessions, and
// fall back to the full download when that is actually fewer requests (small
// events with many sessions).
//
// No route or database imports: the caller passes in how to fetch, so the
// tests can count requests.
import type { Resource } from "./reportEvents";

type Page = { data?: unknown; included?: unknown; meta?: { total_count?: unknown }; links?: { next?: unknown } };
export type CheckInFetchers = {
  page: (url: string) => Promise<Page>;
  all: (url: string) => Promise<{ data: Resource[]; included: Resource[] }>;
};

const PER_PAGE = 100;
// Planning Center allows about 100 requests per 20 seconds; four at a time
// stays under that (planningCenterRequest also waits when told to).
const CONCURRENCY = 4;

export async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await run(items[index]);
    }
  }));
  return results;
}

export function periodCheckInsUrl(eventUrl: string, periodId: string, filter: "attendee" | "first_time", includePerson = false): string {
  return `${eventUrl}/event_periods/${encodeURIComponent(periodId)}/check_ins?filter=${filter}${includePerson ? "&include=person" : ""}&per_page=${PER_PAGE}`;
}

// Attendee check-ins for these sessions only.
export async function attendeesForPeriods(eventUrl: string, periodIds: string[], fetchers: CheckInFetchers): Promise<Resource[]> {
  const pages = await mapLimit(periodIds, CONCURRENCY, (id) => fetchers.all(periodCheckInsUrl(eventUrl, id, "attendee")));
  return pages.flatMap((page) => page.data);
}

export type EventCheckIns = { checkIns: Resource[]; included: Resource[]; firstTime: Resource[]; windowed: boolean };

// Requests to read `wanted` of an event's sessions one by one: attendees
// (assuming average-size sessions) plus first-timers.
export function windowedRequests(totalCheckIns: number, allSessions: number, wanted: number): number {
  const perSession = allSessions ? totalCheckIns / allSessions : 0;
  return wanted * (Math.max(1, Math.ceil(perSession / PER_PAGE)) + 1);
}

// Attendee (with people) and first-time check-ins. `wantedPeriodIds` null
// means the whole history. `windowed` tells the caller which it got.
export async function loadEventCheckIns(
  eventUrl: string,
  allSessions: number,
  wantedPeriodIds: string[] | null,
  fetchers: CheckInFetchers,
): Promise<EventCheckIns> {
  const attendeeUrl = `${eventUrl}/check_ins?filter=attendee&include=person&per_page=${PER_PAGE}`;
  const firstTimeUrl = `${eventUrl}/check_ins?filter=first_time&per_page=${PER_PAGE}`;
  const list = (value: unknown) => (Array.isArray(value) ? value as Resource[] : []);
  const loadAll = async (firstPage?: Page): Promise<EventCheckIns> => {
    const next = firstPage?.links?.next;
    const [attendees, firstTime] = await Promise.all([
      firstPage
        ? (typeof next === "string" && next ? fetchers.all(next) : Promise.resolve({ data: [], included: [] }))
        : fetchers.all(attendeeUrl),
      fetchers.all(firstTimeUrl),
    ]);
    return {
      checkIns: [...list(firstPage?.data), ...attendees.data],
      included: [...list(firstPage?.included), ...attendees.included],
      firstTime: firstTime.data,
      windowed: false,
    };
  };
  if (!wantedPeriodIds) return loadAll();

  // The first page says how big the history is.
  const firstPage = await fetchers.page(attendeeUrl);
  const total = Number(firstPage.meta?.total_count);
  const remainingPages = Math.ceil(total / PER_PAGE) - 1;
  if (!Number.isFinite(total) || remainingPages <= windowedRequests(total, allSessions, wantedPeriodIds.length)) return loadAll(firstPage);

  const sessions = await mapLimit(wantedPeriodIds, CONCURRENCY, async (id) => {
    const attendees = await fetchers.all(periodCheckInsUrl(eventUrl, id, "attendee", true));
    // A session nobody attended has no first-timers to ask about.
    const firstTime = attendees.data.length ? await fetchers.all(periodCheckInsUrl(eventUrl, id, "first_time")) : { data: [] };
    return { attendees, firstTime: firstTime.data };
  });
  return {
    checkIns: sessions.flatMap((session) => session.attendees.data),
    included: sessions.flatMap((session) => session.attendees.included),
    firstTime: sessions.flatMap((session) => session.firstTime),
    windowed: true,
  };
}
