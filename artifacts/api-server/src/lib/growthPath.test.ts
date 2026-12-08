import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeGrowthStatus,
  DEFAULT_STEPS,
  normalizeGrowthSettings,
  resolveBaptizedField,
  stepSources,
  type StepSources,
} from "./growthPath";
import type { EngagementFieldKeys } from "./engagement";

const keys: EngagementFieldKeys = { thrive: "field:1", serveClass: "field:2", lastServed: "field:3", giving: null, leadership: "field:4" };
const baptized = "field:5";
const allSources: StepSources = { thrive: true, baptism: true, serveClass: true, serving: true, transform: true, tcCollege: true, leadership: true };
const asOf = "2026-12-08";
const noFacts = { fields: {}, transformWeeksAttended: [], tcCollegeWeeksAttended: [] };

test("normalizeGrowthSettings fills defaults and keeps saved order", () => {
  const empty = normalizeGrowthSettings({});
  assert.deepEqual(empty.steps.map((step) => step.key), DEFAULT_STEPS.map((step) => step.key));
  assert.equal(empty.showOnDashboard, true);
  assert.equal(empty.transformWeeks, 8);

  const saved = normalizeGrowthSettings({
    steps: [
      { key: "baptism", label: "Get Baptized", actionUrl: "javascript:alert(1)" },
      { key: "thrive", enabled: false, actionUrl: "https://example.com/thrive" },
      { key: "bogus" },
      { key: "baptism" },
    ],
    transformWeeks: 999,
    baptizedField: "not a key",
  });
  assert.deepEqual(saved.steps.slice(0, 3).map((step) => step.key), ["baptism", "thrive", "serveClass"]);
  assert.equal(saved.steps.length, 7);
  assert.equal(saved.steps[0].label, "Get Baptized");
  assert.equal(saved.steps[0].actionUrl, "", "unsafe links are dropped");
  assert.equal(saved.steps[1].enabled, false);
  assert.equal(saved.steps[1].actionUrl, "https://example.com/thrive");
  assert.equal(saved.transformWeeks, 8);
  assert.equal(saved.baptizedField, null);
});

test("resolveBaptizedField matches by label unless a synced pick is saved", () => {
  const synced = [{ key: "field:9", label: "Thrive" }, { key: "field:5", label: "Baptized?" }, { key: "field:7", label: "Other" }];
  assert.equal(resolveBaptizedField(null, synced), "field:5");
  assert.equal(resolveBaptizedField("field:7", synced), "field:7");
  assert.equal(resolveBaptizedField("field:404", synced), "field:5");
  assert.equal(resolveBaptizedField(null, []), null);
});

test("stepSources follows field picks and tracked item roles", () => {
  const sources = stepSources({ ...keys, leadership: null }, null, [{ kind: "group", id: "1", name: "G", role: "transform" }]);
  assert.equal(sources.baptism, false);
  assert.equal(sources.leadership, false);
  assert.equal(sources.transform, true);
  assert.equal(sources.tcCollege, false);
});

test("first unfinished step is next; later steps done out of order stay checked", () => {
  const settings = normalizeGrowthSettings({});
  const status = computeGrowthStatus(settings, allSources, keys, baptized, {
    fields: { "field:1": "2026-03-01", "field:5": "No", "field:3": "11/30/2026" },
    transformWeeksAttended: ["2026-11-30", "2025-01-06"],
    tcCollegeWeeksAttended: [],
  }, asOf, 90);
  const states = Object.fromEntries(status.steps.map((step) => [step.key, step.state]));
  assert.deepEqual(states, {
    thrive: "done", baptism: "next", serveClass: "upcoming", serving: "done",
    transform: "done", tcCollege: "upcoming", leadership: "upcoming",
  });
  assert.equal(status.nextKey, "baptism");
  assert.equal(status.completed, 3);
  assert.equal(status.total, 7);
  const thrive = status.steps.find((step) => step.key === "thrive")!;
  assert.equal(thrive.detail, "Completed Mar 1, 2026");
  const next = status.steps.find((step) => step.key === "baptism")!;
  assert.ok(next.nextText);
  assert.equal(next.actionUrl, null, "no button without a link");
});

test("lapsed serving and old attendance don't count", () => {
  const status = computeGrowthStatus(normalizeGrowthSettings({}), allSources, keys, baptized, {
    fields: { "field:3": "2026-06-01" },
    transformWeeksAttended: ["2026-09-01"],
    tcCollegeWeeksAttended: ["2025-01-06"],
  }, asOf, 90);
  const serving = status.steps.find((step) => step.key === "serving")!;
  assert.equal(serving.state, "upcoming");
  assert.equal(serving.detail, "Last served Jun 1, 2026");
  assert.equal(status.steps.find((step) => step.key === "transform")!.state, "upcoming");
  assert.equal(status.steps.find((step) => step.key === "tcCollege")!.state, "upcoming");
  assert.equal(status.completed, 0);
});

test("disabled steps are hidden, untracked ones never block", () => {
  const settings = normalizeGrowthSettings({ steps: [{ key: "baptism", actionUrl: "/tracks", actionLabel: "Sign up" }, { key: "leadership", enabled: false }] });
  const status = computeGrowthStatus(settings, { ...allSources, baptism: false }, keys, null, noFacts, asOf, 90);
  assert.equal(status.steps.some((step) => step.key === "leadership"), false);
  assert.equal(status.steps[0].state, "untracked");
  assert.equal(status.nextKey, "thrive");
  assert.equal(status.total, 5);
});

test("action button shows only on the next step", () => {
  const settings = normalizeGrowthSettings({ steps: [{ key: "thrive", actionUrl: "https://example.com/thrive" }, { key: "baptism", actionUrl: "/baptism", actionLabel: "Sign up" }] });
  const status = computeGrowthStatus(settings, allSources, keys, baptized, { ...noFacts, fields: { "field:1": "Yes" } }, asOf, 90);
  assert.equal(status.steps[0].actionUrl, null);
  assert.equal(status.steps[1].actionUrl, "/baptism");
  assert.equal(status.steps[1].actionLabel, "Sign up");
});

test("everything done leaves no next step", () => {
  const status = computeGrowthStatus(normalizeGrowthSettings({}), allSources, keys, baptized, {
    fields: { "field:1": "Yes", "field:2": "Yes", "field:3": "2026-12-01", "field:4": "Leader", "field:5": "Yes" },
    transformWeeksAttended: ["2026-12-07"],
    tcCollegeWeeksAttended: ["2026-10-05"],
  }, asOf, 90);
  assert.equal(status.nextKey, null);
  assert.equal(status.completed, 7);
});

test("blank milestone fields are flagged, answered ones are not", () => {
  const status = computeGrowthStatus(normalizeGrowthSettings({}), allSources, keys, baptized, {
    fields: { "field:1": "Yes", "field:5": "No", "field:2": "  " },
    transformWeeksAttended: [],
    tcCollegeWeeksAttended: [],
  }, asOf, 90);
  const blank = Object.fromEntries(status.steps.map((step) => [step.key, step.blankOnProfile]));
  assert.deepEqual(blank, {
    thrive: false, baptism: false, serveClass: true, serving: false,
    transform: false, tcCollege: false, leadership: false,
  });
  assert.equal(status.blankCount, 1);
});

test("an empty profile flags only the self-reported milestones", () => {
  const status = computeGrowthStatus(normalizeGrowthSettings({}), allSources, keys, baptized, { ...noFacts, fields: null }, asOf, 90);
  assert.equal(status.blankCount, 3);
  assert.equal(status.steps[0].blankOnProfile, true);
  assert.equal(status.steps[0].state, "next");
});

test("profileUrl keeps safe links only", () => {
  assert.equal(normalizeGrowthSettings({ profileUrl: "https://tc.churchcenter.com/me/profile" }).profileUrl, "https://tc.churchcenter.com/me/profile");
  assert.equal(normalizeGrowthSettings({ profileUrl: "javascript:alert(1)" }).profileUrl, "");
  assert.equal(normalizeGrowthSettings({}).profileUrl, "");
});
