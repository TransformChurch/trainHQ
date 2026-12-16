import assert from "node:assert/strict";
import test from "node:test";
import { MAX_RECIPIENTS, resolveRecipientsFromGroups, resolveRecipientsFromLists } from "./groupBroadcasts";

// Audit finding 1.10 (AUDIT_LOG.md Phase 1): resolveRecipientsFromGroups()
// used to swallow every per-person lookup failure -- including an
// expired/revoked Planning Center access token (401/403) -- behind the same
// "Person <id>" / no-contact-info fallback used for a genuine per-person
// issue. These tests prove the fix: an auth failure now propagates instead
// of being silently reported as "no phone/email on file", while a
// non-auth, per-person failure (e.g. a 404 for a deleted person) still
// falls back the way it always did.

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

function membershipsResponse(personIds: string[]) {
  return new Response(JSON.stringify({
    data: personIds.map((id) => ({
      id: `membership-${id}`,
      relationships: { person: { data: { id, type: "Person" } } },
    })),
    links: { next: null },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

function personResponse(id: string, name: string, phone: string, email: string) {
  return new Response(JSON.stringify({
    data: {
      id,
      attributes: { first_name: name.split(" ")[0], last_name: name.split(" ")[1] ?? "" },
    },
    included: [
      { type: "PhoneNumber", attributes: { number: phone, location: "Mobile" } },
      { type: "Email", attributes: { address: email } },
    ],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
}

test("resolves group members' contact info for the happy path", async () => {
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/memberships")) return membershipsResponse(["1", "2"]);
    if (url.endsWith("/people/1?include=emails,phone_numbers")) {
      return personResponse("1", "Jordan Rivera", "555-0100", "jordan@example.com");
    }
    if (url.endsWith("/people/2?include=emails,phone_numbers")) {
      return personResponse("2", "Casey Lee", "555-0101", "casey@example.com");
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const recipients = await resolveRecipientsFromGroups(["group-1"], "access-token");
  assert.deepEqual(recipients.sort((a, b) => a.name.localeCompare(b.name)), [
    { name: "Casey Lee", phone: "555-0101", email: "casey@example.com" },
    { name: "Jordan Rivera", phone: "555-0100", email: "jordan@example.com" },
  ]);
});

test("a genuine per-person failure (404) still falls back to a placeholder, not an auth error", async () => {
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/memberships")) return membershipsResponse(["1"]);
    return new Response("not found", { status: 404 });
  };

  const recipients = await resolveRecipientsFromGroups(["group-1"], "access-token");
  assert.deepEqual(recipients, [{ name: "Person 1", phone: null, email: null }]);
});

test("an expired/revoked Planning Center token (403) propagates instead of being reported as missing contact info", async () => {
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/memberships")) return membershipsResponse(["1", "2"]);
    return new Response("forbidden", { status: 403 });
  };

  await assert.rejects(
    () => resolveRecipientsFromGroups(["group-1"], "access-token"),
    (err: unknown) => {
      // Before the fix, this call resolved successfully with
      // [{ name: "Person 1", phone: null, email: null }, ...] -- silently
      // misreporting an expired connection as "nobody has contact info."
      assert.equal((err as { status?: number }).status, 403);
      return true;
    },
  );
});

// --- Planning Center Lists -------------------------------------------------

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function listPerson(id: string, first: string, phoneIds: string[], emailIds: string[]) {
  return {
    id,
    type: "Person",
    attributes: { first_name: first, last_name: "Test" },
    relationships: {
      phone_numbers: { data: phoneIds.map((value) => ({ type: "PhoneNumber", id: value })) },
      emails: { data: emailIds.map((value) => ({ type: "Email", id: value })) },
    },
  };
}

test("lists: pages through members, matches contacts to the right person, and de-dupes across lists", async () => {
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/lists/A/people") && !url.includes("offset")) {
      return json({
        data: [listPerson("1", "Ann", ["p1", "p2"], ["e1"])],
        included: [
          { type: "PhoneNumber", id: "p1", attributes: { number: "555-0001", location: "Home" } },
          { type: "PhoneNumber", id: "p2", attributes: { number: "555-0002", location: "Mobile" } },
          { type: "Email", id: "e1", attributes: { address: "ann@example.com" } },
        ],
        links: { next: "https://api.planningcenteronline.com/people/v2/lists/A/people?offset=100" },
        meta: { total_count: 101 },
      });
    }
    if (url.includes("offset=100")) return json({ data: [listPerson("2", "Bo", [], [])], included: [], links: {} });
    if (url.includes("/lists/B/people")) {
      return json({
        data: [listPerson("1", "Ann", ["p2"], [])],
        included: [{ type: "PhoneNumber", id: "p2", attributes: { number: "555-0002", location: "Mobile" } }],
        links: {},
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  const recipients = await resolveRecipientsFromLists(["A", "B"], "token");
  assert.equal(recipients.length, 2);
  assert.equal(recipients[0].phone, "555-0002");
  assert.deepEqual(recipients[1], { name: "Bo Test", phone: null, email: null });
  assert.equal(urls.length, 3);
});

test("lists: someone returned without contact details is looked up individually", async () => {
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/lists/A/people")) return json({ data: [{ id: "9", type: "Person", attributes: {} }], links: {} });
    if (url.endsWith("/people/9?include=emails,phone_numbers")) return personResponse("9", "Cy Test", "555-0009", "cy@example.com");
    throw new Error(`Unexpected URL: ${url}`);
  };
  assert.deepEqual(await resolveRecipientsFromLists(["A"], "token"), [{ name: "Cy Test", phone: "555-0009", email: "cy@example.com" }]);
});

test("lists: an oversized list is refused after one request", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return json({ data: [], links: { next: "https://example.com/next" }, meta: { total_count: 25_459 } });
  };
  await assert.rejects(() => resolveRecipientsFromLists(["A"], "token"), (err: unknown) => {
    assert.equal((err as { status?: number }).status, 400);
    assert.match((err as Error).message, new RegExp(MAX_RECIPIENTS.toLocaleString("en-US")));
    return true;
  });
  assert.equal(calls, 1);
});

test("lists: a 403 propagates", async () => {
  globalThis.fetch = async () => new Response("forbidden", { status: 403 });
  await assert.rejects(() => resolveRecipientsFromLists(["A"], "token"), (err: unknown) => (err as { status?: number }).status === 403);
});
