import { test } from "node:test";
import assert from "node:assert/strict";
import { attendeesForPeriods, loadEventCheckIns, mapLimit, type CheckInFetchers } from "./checkInWindow";
import { buildWeeklyHistory, genderByPersonFromIncluded, weekStartFor } from "./checkinsHistory";
import { reportFirstTimers, type Resource } from "./reportEvents";

const EVENT = "https://pco.test/events/1";

// A fake event: `weeks` weekly sessions, `perWeek` check-ins each. People
// come back, so most check-ins aren't someone's first.
function fakeEvent(weeks: number, perWeek: number) {
  const periods: Resource[] = [];
  const checkIns: (Resource & { first: boolean })[] = [];
  const seen = new Set<string>();
  for (let week = 0; week < weeks; week += 1) {
    const startsAt = new Date(Date.UTC(2024, 0, 7, 15) + week * 7 * 86_400_000).toISOString();
    periods.push({ id: `p${week}`, attributes: { starts_at: startsAt } });
    for (let index = 0; index < perWeek; index += 1) {
      const person = String((index * 7 + week * 3) % (perWeek * 2 + week));
      checkIns.push({
        id: `c${week}-${index}`,
        attributes: { created_at: startsAt },
        relationships: { event_period: { data: { id: `p${week}` } }, person: { data: { id: person } } },
        first: !seen.has(person),
      });
      seen.add(person);
    }
  }
  let requests = 0;
  const page = async (url: string) => {
    requests += 1;
    const parsed = new URL(url);
    const period = parsed.pathname.match(/event_periods\/([^/]+)/)?.[1];
    const offset = Number(parsed.searchParams.get("offset") ?? 0);
    const rows = checkIns.filter((row) => (!period || row.relationships!.event_period!.data!.id === period)
      && (parsed.searchParams.get("filter") !== "first_time" || row.first));
    parsed.searchParams.set("offset", String(offset + 100));
    const data = rows.slice(offset, offset + 100);
    return {
      data,
      included: parsed.searchParams.has("include") ? data.map((row) => ({ id: row.relationships!.person!.data!.id!, type: "Person", attributes: { gender: "M" } })) : [],
      meta: { total_count: rows.length },
      links: rows.length > offset + 100 ? { next: parsed.toString() } : {},
    };
  };
  const all = async (url: string) => {
    const data: Resource[] = [];
    const included: Resource[] = [];
    let next: string | undefined = url;
    while (next) {
      const result: Awaited<ReturnType<typeof page>> = await page(next);
      data.push(...result.data);
      included.push(...result.included);
      next = result.links.next;
    }
    return { data, included };
  };
  const fetchers: CheckInFetchers = { page, all };
  return { periods, checkIns, fetchers, requests: () => requests };
}

test("a big event reads only the wanted sessions, with the same report numbers as the full history", async () => {
  const full = fakeEvent(189, 200);
  const everything = await loadEventCheckIns(EVENT, 189, null, full.fetchers);
  assert.equal(everything.windowed, false);

  const small = fakeEvent(189, 200);
  const wanted = small.periods.slice(-27);
  const since = weekStartFor(String(wanted[0].attributes!.starts_at));
  const part = await loadEventCheckIns(EVENT, 189, wanted.map((period) => period.id), small.fetchers);
  assert.equal(part.windowed, true);
  assert.ok(small.requests() * 4 < full.requests(), `${small.requests()} vs ${full.requests()} requests`);

  const sessionIds = new Set(small.periods.slice(-13).map((period) => period.id));
  const report = (data: typeof everything) => {
    const inRange = data.checkIns.filter((row) => sessionIds.has(row.relationships!.event_period!.data!.id!));
    const event = { eventId: "1", eventName: "E", periods: small.periods, ...data };
    return { rows: inRange.map((row) => row.id).sort(), firstTimers: [...reportFirstTimers(event, inRange)].sort() };
  };
  assert.deepEqual(report(part), report(everything));
  assert.ok(report(part).firstTimers.length > 0);

  const starts = new Map(small.periods.map((period) => [period.id, String(period.attributes!.starts_at)]));
  const history = (data: typeof everything) =>
    buildWeeklyHistory(data.checkIns, starts, genderByPersonFromIncluded(data.included), since, new Date("2030-01-01"), data.firstTime);
  assert.deepEqual(history(part), history(everything));
});

test("a small event with many sessions still downloads the full list", async () => {
  const event = fakeEvent(100, 8);
  const result = await loadEventCheckIns(EVENT, 100, event.periods.slice(-27).map((period) => period.id), event.fetchers);
  assert.equal(result.windowed, false);
  assert.equal(result.checkIns.length, 800);
  assert.ok(event.requests() < 27);
});

test("attendeesForPeriods returns exactly those sessions' check-ins", async () => {
  const event = fakeEvent(189, 200);
  const rows = await attendeesForPeriods(EVENT, ["p188"], event.fetchers);
  assert.equal(rows.length, 200);
  assert.equal(event.requests(), 2);
});

test("mapLimit keeps order and never runs more than the limit", async () => {
  let running = 0;
  let most = 0;
  const result = await mapLimit([5, 1, 4, 2, 3], 2, async (value) => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, value));
    running -= 1;
    return value * 10;
  });
  assert.deepEqual(result, [50, 10, 40, 20, 30]);
  assert.equal(most, 2);
});
