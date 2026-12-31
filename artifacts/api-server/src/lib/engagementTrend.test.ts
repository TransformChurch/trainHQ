import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays } from "./checkinsHistory";
import { personRates, trendSeries, windowWeeks, type PresenceRow, type WeekRow } from "./engagementMetrics";

test("every trend point matches a from-scratch count of its window", () => {
  const last = "2026-12-21";
  const all = windowWeeks(last, 40);
  for (const saved of [40, 20]) {
    const weekRows: WeekRow[] = [];
    const presence: PresenceRow[] = [];
    all.slice(-saved).forEach((weekStart, week) => {
      if (week % 11 === 5) return; // no row at all that week
      const off = week % 7 === 3; // sessions, but nobody came
      const people = off ? [] : Array.from({ length: 30 }, (_, index) => String((index * 13 + week * 5) % 71));
      weekRows.push({ weekStart, sessions: 1, attendees: off ? 0 : new Set(people).size, firstTimers: 1 });
      for (const personId of new Set(people)) presence.push({ weekStart, personId });
    });
    for (const weeks of [4, 8, 12, 26]) {
      for (const point of trendSeries(weekRows, presence, last, weeks, 26)) {
        const window = windowWeeks(point.weekStart, weeks);
        if (window[0] < weekRows[0].weekStart) {
          assert.equal(point.rollingRate, null);
          continue;
        }
        const rates = [...personRates(weekRows, presence, window).values()];
        const expected = rates.reduce((sum, rate) => sum + rate, 0) / rates.length;
        assert.ok(Math.abs(point.rollingRate! - expected) < 1e-12, `${point.weekStart} / ${weeks}`);
      }
    }
  }
  assert.equal(addDays(last, -7), all[38]);
});
