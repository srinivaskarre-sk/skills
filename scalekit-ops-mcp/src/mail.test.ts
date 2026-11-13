import test from "node:test";
import assert from "node:assert/strict";
import { MAIL_PROVIDERS, MAX_RESULTS, buildGetRequest, buildLabelsRequest, buildMailRequest, buildThreadRequest, configuredMailProviders, extractLinks, shapeMailData, shapeMailResult } from "./mail.js";

const creds = { SCALEKIT_ENV_URL: "https://x.scalekit.com", SCALEKIT_CLIENT_ID: "id", SCALEKIT_CLIENT_SECRET: "s" };

test("providers need Scalekit credentials and a connected account", () => {
  assert.deepEqual(configuredMailProviders({}), []);
  assert.deepEqual(configuredMailProviders({ ...creds }), []);
  assert.deepEqual(configuredMailProviders({ GMAIL_CONNECTED_ACCOUNT_ID: "ca_1" }), []);
  assert.deepEqual(configuredMailProviders({ ...creds, GMAIL_CONNECTED_ACCOUNT_ID: "ca_1" }), ["gmail"]);
});

test("request always uses the fixed fetch tool and the env account", () => {
  const r = buildMailRequest({ provider: "gmail", query: " is:unread ", maxResults: 5 }, { GMAIL_CONNECTED_ACCOUNT_ID: "ca_1" });
  assert.deepEqual(r, { toolName: "gmail_fetch_mails", connectedAccountId: "ca_1", params: { query: "is:unread", max_results: 5 } });
  assert.throws(() => buildMailRequest({ provider: "gmail" }, {}), /not configured/);
  assert.throws(() => buildMailRequest({ provider: "slack" as never }, {}), /unknown provider/);
});

test("maxResults is clamped and long queries rejected", () => {
  const env = { GMAIL_CONNECTED_ACCOUNT_ID: "ca_1" };
  assert.equal(buildMailRequest({ provider: "gmail", maxResults: 9999 }, env).params.max_results, MAX_RESULTS);
  assert.equal(buildMailRequest({ provider: "gmail", maxResults: 0 }, env).params.max_results, 1);
  assert.throws(() => buildMailRequest({ provider: "gmail", query: "a".repeat(501) }, env), /longer than/);
});

test("every allowlisted tool is a Gmail read tool, never a mutation", () => {
  const read = new Set(["gmail_fetch_mails", "gmail_get_message_by_id", "gmail_get_thread_by_id", "gmail_list_labels"]);
  for (const tool of Object.values(MAIL_PROVIDERS.gmail.tools)) {
    assert.ok(read.has(tool), tool);
    assert.match(tool, /^gmail_(fetch|get|list)_/);
    assert.doesNotMatch(tool, /send|delete|create|modify|update|trash|draft|insert|import|watch/);
  }
});

test("get/thread/labels requests use fixed tools, validated ids and no raw format", () => {
  const env = { GMAIL_CONNECTED_ACCOUNT_ID: "ca_1" };
  assert.deepEqual(buildGetRequest({ provider: "gmail", messageId: "18c3ab" }, env), {
    toolName: "gmail_get_message_by_id", connectedAccountId: "ca_1", params: { message_id: "18c3ab", format: "full" },
  });
  assert.deepEqual(buildThreadRequest({ provider: "gmail", threadId: "t_1", format: "metadata" }, env).params, { thread_id: "t_1", format: "metadata" });
  assert.equal(buildLabelsRequest({ provider: "gmail" }, env).toolName, "gmail_list_labels");
  assert.throws(() => buildGetRequest({ provider: "gmail", messageId: "a/../b" }, env), /messageId/);
  assert.throws(() => buildGetRequest({ provider: "gmail", messageId: "ok", format: "raw" as never }, env), /raw is not exposed/);
  assert.deepEqual(buildMailRequest({ provider: "gmail", format: "full", labelIds: ["INBOX"], pageToken: "p", includeSpamTrash: true, maxResults: 2 }, env).params,
    { max_results: 2, format: "full", label_ids: ["INBOX"], page_token: "p", include_spam_trash: true });
});

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const message = (extra = {}) => ({
  id: "m1", threadId: "t1", labelIds: ["INBOX"], snippet: "hi",
  payload: {
    mimeType: "multipart/mixed",
    headers: [{ name: "From", value: "a@x.com" }, { name: "Subject", value: "Hello" }, { name: "X-Other", value: "drop" }],
    parts: [
      { mimeType: "multipart/alternative", parts: [
        { mimeType: "text/plain", body: { data: b64("plain body \u00e9") } },
        { mimeType: "text/html", body: { data: b64("<p>html body</p>") } },
      ] },
      { mimeType: "application/pdf", filename: "r.pdf", body: { size: 12, attachmentId: "att" } },
    ],
  },
  ...extra,
});

test("decodes the readable body, keeps wanted headers and lists attachments without content", () => {
  const m: any = shapeMailData(message());
  assert.equal(m.bodyText, "plain body \u00e9");
  assert.equal(m.bodySource, "text/plain");
  assert.deepEqual(m.headers, { from: "a@x.com", subject: "Hello" });
  assert.deepEqual(m.attachments, [{ filename: "r.pdf", mimeType: "application/pdf", size: 12 }]);
  assert.equal(JSON.stringify(m).includes("attachmentId"), false);
});

test("html-only mail is stripped to text; thread and list shapes are handled", () => {
  const htmlOnly = { id: "m2", payload: { mimeType: "text/html", body: { data: b64("<style>x{}</style><div>Hi&nbsp;there</div><p>Bye</p>") } } };
  assert.equal((shapeMailData(htmlOnly) as any).bodyText, "Hi there\nBye");
  assert.equal((shapeMailData({ message: message() }) as any).id, "m1");
  const list: any = shapeMailData({ messages: [message(), { id: "bare" }], nextPageToken: "n" });
  assert.equal(list.nextPageToken, "n");
  assert.equal(list.messages[0].bodyText, "plain body \u00e9");
  assert.deepEqual(list.messages[1], { id: "bare" });
  assert.deepEqual(shapeMailData({ labels: [{ id: "INBOX" }] }), { labels: [{ id: "INBOX" }] });
});

test("body is capped", () => {
  const big = { id: "m3", payload: { mimeType: "text/plain", body: { data: b64("x".repeat(150_000)) } } };
  const m: any = shapeMailData(big);
  assert.equal(m.bodyText.length, 100_000);
  assert.equal(m.bodyTruncated, true);
});

test("large provider payloads are truncated", () => {
  assert.deepEqual(shapeMailResult({ a: 1 }), { truncated: false, data: { a: 1 } });
  assert.equal(shapeMailResult({ body: "x".repeat(300_000) }).truncated, true);
});

const URL1 = "https://auth.example.com/magic?token=abc123&redirect=%2Fhome";
const button = `<table><tr><td><a href="${URL1.replace(/&/g, "&amp;")}" style="x"><span>Sign in</span></a></td></tr></table><a href="mailto:help@x.com">help</a><a href="#top">top</a><a href="javascript:alert(1)">x</a>`;

test("button URL is kept for an HTML-only magic-link email", () => {
  const m: any = shapeMailData({ id: "m", payload: { mimeType: "text/html", body: { data: b64(`<p>Click below</p>${button}`) } } });
  assert.deepEqual(m.links, [{ text: "Sign in", url: URL1 }]);
  assert.ok(m.bodyText.includes(`Sign in (${URL1})`), m.bodyText);
});

test("button URL is kept when a text/plain part exists that does not contain it", () => {
  const m: any = shapeMailData({
    id: "m",
    payload: { mimeType: "multipart/alternative", parts: [
      { mimeType: "text/plain", body: { data: b64("Click the button to accept your invite.") } },
      { mimeType: "text/html", body: { data: b64(`<p>Accept</p>${button}`) } },
    ] },
  });
  assert.equal(m.bodySource, "text/plain");
  assert.deepEqual(m.links.map((l: any) => l.url), [URL1]);
});

test("bare URLs in plain text are found, trailing punctuation dropped, duplicates merged", () => {
  const links = extractLinks(`<a href="${URL1.replace(/&/g, "&amp;")}">Go</a>`, `Open ${URL1}. Or https://b.example.com/x, thanks`);
  assert.deepEqual(links, [{ text: "Go", url: URL1 }, { text: "", url: "https://b.example.com/x" }]);
});

test("non-http links are ignored and the list is capped", () => {
  assert.deepEqual(extractLinks('<a href="mailto:a@b.c">m</a><a href="tel:1">t</a><a href="/rel">r</a>', ""), []);
  const many = Array.from({ length: 80 }, (_, i) => `<a href="https://x.com/${i}">l${i}</a>`).join("");
  assert.equal(extractLinks(many, "").length, 50);
});
