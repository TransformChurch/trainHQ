import { test } from "node:test";
import assert from "node:assert/strict";
import { autoSummary, extractQuestions, parseAiSummary, suggestNextStep, summarizeWaiting } from "./onboardingSummary";
import { buildAlertEmail } from "./onboardingInbox";

test("questions are pulled out of the message, in order, without repeats", () => {
  const text = "Hi! I'd love to help with sound on Sundays. What are the next steps?\nDo I need a background check? What are the next steps?";
  assert.deepEqual(extractQuestions(text), ["What are the next steps?", "Do I need a background check?"]);
  assert.deepEqual(extractQuestions("Thanks, see you Sunday."), []);
  assert.deepEqual(extractQuestions("- Is there parking?\n> quoted?"), ["Is there parking?", "quoted?"]);
});

test("a question wrapped across two lines stays whole", () => {
  assert.deepEqual(
    extractQuestions("I'd love to help on the production team on Sundays. What are the next\nsteps? Do I need a background check first?\n\nThanks,\nAndrew"),
    ["What are the next steps?", "Do I need a background check first?"],
  );
});

test("at most five questions are listed", () => {
  const text = Array.from({ length: 8 }, (_, i) => `Question number ${i}?`).join(" ");
  assert.equal(extractQuestions(text).length, 5);
});

test("the next step fits the message", () => {
  assert.equal(suggestNextStep("Thanks!", []), "No answer needed. Mark the conversation Done unless you want to send a quick note back.");
  assert.equal(
    suggestNextStep("I'd love to volunteer. What are the next steps?", ["What are the next steps?"]),
    "Answer their question and welcome them and share the first step to join the team.",
  );
  assert.equal(suggestNextStep("I'm available Sunday mornings.", []), "Confirm a day and time.");
  assert.equal(suggestNextStep("Here is my info.", []), "Read their message and reply in the chat.");
  assert.match(suggestNextStep("Do I need a background check? When should I come?", ["Do I need a background check?", "When should I come?"]), /^Answer their 2 questions, confirm a day and time and tell them what's needed for the background check/);
});

test("a well-formed AI answer is used; a broken one is not", () => {
  assert.deepEqual(parseAiSummary('Sure: {"questions":["Is there parking?"],"nextStep":"Tell her where to park."}'), {
    questions: ["Is there parking?"],
    nextStep: "Tell her where to park.",
  });
  assert.equal(parseAiSummary("no json here"), null);
  assert.equal(parseAiSummary('{"questions":[]}'), null);
  assert.deepEqual(parseAiSummary('{"questions":"oops","nextStep":"Reply."}'), { questions: [], nextStep: "Reply." });
});

test("without an API key the summary is worked out from the text", async () => {
  delete process.env.ANTHROPIC_API_KEY;
  const summary = await summarizeWaiting({ chatLabel: "Kids · Rutherford", contactName: "Nina", messages: ["Can I serve at check-in?"] });
  assert.deepEqual(summary, autoSummary("Can I serve at check-in?"));
  assert.equal(summary.source, "auto");
});

test("with an API key Claude writes it; if Claude fails it falls back", async () => {
  const realFetch = globalThis.fetch;
  process.env.ANTHROPIC_API_KEY = "sk-test";
  let request: any = null;
  try {
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      request = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ content: [{ type: "text", text: '{"questions":["Can she serve at check-in?"],"nextStep":"Invite Nina to shadow check-in this Sunday."}' }] }), { status: 200 });
    }) as typeof fetch;
    const ai = await summarizeWaiting({ chatLabel: "Kids · Rutherford", contactName: "Nina", messages: ["Can I serve at check-in?"] });
    assert.equal(ai.source, "ai");
    assert.equal(ai.nextStep, "Invite Nina to shadow check-in this Sunday.");
    assert.equal(request.model, "claude-haiku-5-5");
    assert.ok(request.messages[0].content.includes("Can I serve at check-in?"));

    globalThis.fetch = (async () => new Response("overloaded", { status: 529 })) as typeof fetch;
    const fallback = await summarizeWaiting({ chatLabel: "Kids · Rutherford", contactName: "Nina", messages: ["Can I serve at check-in?"] });
    assert.equal(fallback.source, "auto");
    assert.deepEqual(fallback.questions, ["Can I serve at check-in?"]);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test("the alert names the chat, links to the conversation, and lists questions and the next step", () => {
  process.env.SITE_URL = "https://transformchurch.app";
  const { subject, html } = buildAlertEmail({
    chat: { id: 21, team: "Production", location: "lyndhurst", address: "production.lyndhurst" },
    conversation: { id: 12, contactEmail: "jane.doe@gmail.com", contactName: "Jane Doe" },
    waiting: ["Yes! 8am works.", "Is there parking in the back lot?"],
    summary: { questions: ["Is there parking in the back lot?"], nextStep: "Answer their question.", source: "auto" },
    attachmentCount: 0,
  });
  assert.equal(subject, "Reply waiting in Production · Lyndhurst: Jane Doe");
  assert.ok(html.includes("Jane Doe is waiting for a reply"));
  assert.ok(html.includes("Chat: <strong>Production · Lyndhurst</strong>"));
  assert.ok(html.includes("Open the Production · Lyndhurst chat"));
  assert.ok(html.includes("https://transformchurch.app/onboarding?chat=21&amp;conversation=12"));
  assert.ok(html.includes("<li style=\"margin:0 0 4px;\">Is there parking in the back lot?</li>"));
  assert.ok(html.includes("Answer their question."));
  assert.ok(html.includes("2 messages are waiting."));
  assert.ok(html.includes("Their latest message"));
});

test("the alert escapes what the person wrote", () => {
  const { html } = buildAlertEmail({
    chat: { id: 1, team: "Kids", location: "rutherford", address: "kids.rutherford" },
    conversation: { id: 2, contactEmail: "x@example.com", contactName: "<b>Eve</b>" },
    waiting: ["<script>alert(1)</script>"],
    summary: { questions: [], nextStep: "Reply.", source: "auto" },
    attachmentCount: 1,
  });
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;b&gt;Eve&lt;/b&gt;"));
  assert.ok(html.includes("No direct questions."));
  assert.ok(html.includes("Includes 1 attachment."));
});
