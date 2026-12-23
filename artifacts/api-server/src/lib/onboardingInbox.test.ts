import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildReferences,
  chatAddressFromRecipient,
  chatFromHeader,
  classifyInbound,
  cleanReplyText,
  htmlToText,
  messageIdsIn,
  normalizeChatAddress,
  normalizeEmail,
  replySubject,
  suggestedChatAddress,
  unwrapLines,
  personalReply,
  campusInstagram,
  isInlineImage,
} from "./onboardingInbox";

test("chat addresses are normalized and validated", () => {
  assert.equal(normalizeChatAddress(" Production.Lyndhurst "), "production.lyndhurst");
  assert.equal(normalizeChatAddress("kids.rutherford@transformchurch.app"), "kids.rutherford");
  assert.equal(normalizeChatAddress(".kids"), null);
  assert.equal(normalizeChatAddress("kids..rutherford"), null);
  assert.equal(normalizeChatAddress("kids+tag"), null);
  assert.equal(normalizeChatAddress("has space"), null);
  assert.equal(suggestedChatAddress("Production", "lyndhurst"), "production.lyndhurst");
  assert.equal(suggestedChatAddress("Guest Services", "rutherford"), "guest-services.rutherford");
});

test("the chat is found from the recipient, ignoring +tags and case", () => {
  assert.equal(chatAddressFromRecipient("Production.Lyndhurst@transformchurch.app"), "production.lyndhurst");
  assert.equal(chatAddressFromRecipient("<youth.rutherford+abc@transformchurch.app>"), "youth.rutherford");
  assert.equal(chatAddressFromRecipient("not an address"), null);
});

test("emails are normalized", () => {
  assert.equal(normalizeEmail(" Jane.Doe@Gmail.com "), "jane.doe@gmail.com");
  assert.equal(normalizeEmail("o'brien@example.org"), "o'brien@example.org");
  assert.equal(normalizeEmail("nope"), null);
});

test("reply subjects get one Re:", () => {
  assert.equal(replySubject("Serving on Sundays"), "Re: Serving on Sundays");
  assert.equal(replySubject("RE: Serving on Sundays"), "RE: Serving on Sundays");
  assert.equal(replySubject("  "), "Re: Transform Church");
});

test("references keep the chain, add the message replied to, and dedupe", () => {
  assert.deepEqual(messageIdsIn("<a@x> <b@y>"), ["<a@x>", "<b@y>"]);
  assert.equal(buildReferences("<a@x> <b@y>", "<c@z>"), "<a@x> <b@y> <c@z>");
  assert.equal(buildReferences("<a@x>", "<a@x>"), "<a@x>");
  assert.equal(buildReferences(null, null), "");
  const long = Array.from({ length: 30 }, (_, i) => `<m${i}@x>`).join(" ");
  assert.equal(messageIdsIn(buildReferences(long, "<new@x>")).length, 20);
  assert.ok(buildReferences(long, "<new@x>").endsWith("<new@x>"));
});

test("Gmail quoted history is trimmed", () => {
  const text = "Sounds great, see you Sunday!\n\nOn Mon, Dec 22, 2026 at 3:14 PM Transform Church Production <production.lyndhurst@transformchurch.app> wrote:\n> Hi Jane,\n> Welcome to the team.";
  assert.equal(cleanReplyText(text), "Sounds great, see you Sunday!");
});

test("a wrapped Gmail 'wrote:' line is trimmed", () => {
  const text = "Yes please.\n\nOn Mon, Dec 22, 2026 at 3:14 PM Transform Church Production <\nproduction.lyndhurst@transformchurch.app> wrote:\n\n> Earlier";
  assert.equal(cleanReplyText(text), "Yes please.");
});

test("Outlook headers block is trimmed", () => {
  const text = "Thanks!\r\n\r\n________________________________\r\nFrom: Transform Church Kids <kids.rutherford@transformchurch.app>\r\nSent: Monday, December 22, 2026 3:14 PM\r\nTo: Jane\r\nSubject: Welcome\r\n\r\nHi Jane";
  assert.equal(cleanReplyText(text), "Thanks!");
});

test("mobile sign-offs and signatures are trimmed", () => {
  assert.equal(cleanReplyText("I can serve 2nd service.\n\nSent from my iPhone"), "I can serve 2nd service.");
  assert.equal(cleanReplyText("Count me in\n-- \nJane Doe\n555-0100"), "Count me in");
});

test("a message with nothing above the quote keeps its full text", () => {
  const text = "> quoted only\n> more";
  assert.equal(cleanReplyText(text), text);
});

test("plain new messages are unchanged", () => {
  assert.equal(cleanReplyText("Hi! I'd like to join the production team.\nWhat are the next steps?"), "Hi! I'd like to join the production team.\nWhat are the next steps?");
});

test("html is turned into readable text", () => {
  assert.equal(htmlToText("<div>Hello&nbsp;there</div><p>Line&amp;two</p><style>x{}</style>"), "Hello there\nLine&two");
});

test("auto-replies and bounces are recognized", () => {
  assert.equal(classifyInbound({ "auto-submitted": "auto-replied" }, "jane@example.com", "Hi"), "auto_reply");
  assert.equal(classifyInbound({ "auto-submitted": "no" }, "jane@example.com", "Hi"), "message");
  assert.equal(classifyInbound({}, "jane@example.com", "Automatic reply: Welcome"), "auto_reply");
  assert.equal(classifyInbound({}, "jane@example.com", "Out of Office: back Monday"), "auto_reply");
  assert.equal(classifyInbound({ precedence: "bulk" }, "jane@example.com", "Hi"), "auto_reply");
  assert.equal(classifyInbound({}, "MAILER-DAEMON@mail.example.com", "Hi"), "bounce");
  assert.equal(classifyInbound({ "content-type": "multipart/report; report-type=delivery-status" }, "x@example.com", "Hi"), "bounce");
  assert.equal(classifyInbound({}, "jane@example.com", "Re: Out of town Sunday"), "message");
});

test("replies come from the chat's own address", () => {
  process.env.ONBOARDING_EMAIL_DOMAIN = "";
  assert.equal(
    chatFromHeader({ address: "production.lyndhurst", senderName: "", team: "Production" }),
    "Transform Church Production <production.lyndhurst@transformchurch.app>",
  );
  assert.equal(
    chatFromHeader({ address: "kids.rutherford", senderName: "TC Kids, Rutherford", team: "Kids" }),
    "TC Kids Rutherford <kids.rutherford@transformchurch.app>",
  );
});

test("hard-wrapped lines from Gmail are joined back into sentences", () => {
  const wrapped = "Hi! This is a test of the new Onboarding chats.\n\nI'd love to help on the production team on Sundays. What are the next\nsteps? Do I need a background check first?\n\nThanks,\nAndrew";
  assert.equal(
    unwrapLines(wrapped),
    "Hi! This is a test of the new Onboarding chats.\n\nI'd love to help on the production team on Sundays. What are the next steps? Do I need a background check first?\n\nThanks,\nAndrew",
  );
  // Short lines, lists and quotes are left alone.
  assert.equal(unwrapLines("Thanks,\nAndrew"), "Thanks,\nAndrew");
  const list = "Here is everything I can help with on Sundays and Wednesday nights:\n- sound\n- lights";
  assert.equal(unwrapLines(list), list);
  const quote = "> This is a long quoted line from an earlier email that goes past sixty\n> characters";
  assert.equal(unwrapLines(quote), quote);
});

test("replies to people read like a personal email pointing to the public site and campus Instagram", () => {
  const lyndhurst = personalReply({ text: "Hi Jane!\n\nSee you Sunday.", senderName: "Dana Director", chat: { team: "Production", location: "lyndhurst" } });
  assert.ok(lyndhurst.html.includes("<p style=\"margin:0 0 14px;\">Hi Jane!</p>"));
  assert.ok(lyndhurst.html.includes("Dana Director<br>"));
  assert.ok(lyndhurst.html.includes("Production Team, Transform Church Lyndhurst"));
  assert.ok(lyndhurst.html.includes("Just reply to this email"));
  assert.ok(lyndhurst.html.includes("https://transformchurch.com"));
  assert.ok(lyndhurst.html.includes("@transformchurch_lyndhurst"));
  assert.ok(!lyndhurst.html.includes("transformchurch.app"), "no link to the staff site");
  assert.ok(!lyndhurst.html.includes("<img"), "no logo or banner");
  assert.ok(lyndhurst.text.startsWith("Hi Jane!\n\nSee you Sunday.\n\nDana Director\nProduction Team, Transform Church Lyndhurst"));

  const rutherford = personalReply({ text: "Welcome!", senderName: "Kim Lee", chat: { team: "Kids", location: "rutherford" } });
  assert.ok(rutherford.html.includes("@transformchurchnj"));
  assert.ok(!rutherford.html.includes("transformchurch_lyndhurst"));
  assert.equal(campusInstagram("Lyndhurst"), "transformchurch_lyndhurst");
  assert.equal(campusInstagram("rutherford"), "transformchurchnj");
});

test("signature-image placeholders and inline pictures are left out", () => {
  const outlook = "Who's this?\n\nThank you,\n\n[signatureImage]\n________________________________\nFrom: Transform Church Test <test.lyndhurst@transformchurch.app>\nSent: Wednesday, 23 December 2026 12:41:06\nTo: andrew@transformchurch.com\nSubject: Re: Test";
  assert.equal(cleanReplyText(outlook), "Who's this?\n\nThank you,");
  assert.equal(cleanReplyText("Thanks!\n\n[image: logo.png]"), "Thanks!");
  assert.equal(cleanReplyText("See [image] below? No, this stays."), "See [image] below? No, this stays.");
  assert.equal(isInlineImage({ mimeType: "image/png", disposition: "inline", contentId: "<x>" }), true);
  assert.equal(isInlineImage({ mimeType: "image/png", disposition: "attachment", contentId: "<id-1>" }), true);
  assert.equal(isInlineImage({ mimeType: "image/jpeg", disposition: "attachment", contentId: null }), false);
  assert.equal(isInlineImage({ mimeType: "application/pdf", disposition: "inline", contentId: "<y>" }), false);
});
