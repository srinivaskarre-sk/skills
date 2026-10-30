import test from "node:test";
import assert from "node:assert/strict";
import { deriveEvent, openWebhookStore } from "./webhooks.js";

test("event derived from sender headers first, then JSON body, else null", () => {
  assert.equal(deriveEvent({ "x-github-event": "push" }, '{"type":"ignored"}'), "push");
  assert.equal(deriveEvent({}, '{"type":"invoice.paid"}'), "invoice.paid");
  assert.equal(deriveEvent({}, '{"event_type":"deploy"}'), "deploy");
  assert.equal(deriveEvent({}, "plain text"), null);
  assert.equal(deriveEvent({}, '["array"]'), null);
});

test("insert stores sanitized headers and query returns parsed bodies", () => {
  const store = openWebhookStore(":memory:");
  const { id, event } = store.insert({
    source: "github",
    headers: { "X-GitHub-Event": "push", Authorization: "Bearer secret", Cookie: "s=1", "content-type": "application/json" },
    body: '{"ref":"refs/heads/main"}',
    remoteAddr: "1.2.3.4",
  });
  assert.equal(event, "push");
  const res = store.query({});
  assert.equal(res.count, 1);
  assert.equal(res.lastId, id);
  const row = res.webhooks[0];
  assert.equal(row.source, "github");
  assert.equal(row.event, "push");
  assert.equal(row.contentType, "application/json");
  assert.deepEqual(row.body, { ref: "refs/heads/main" });
  assert.equal(row.headers.authorization, undefined);
  assert.equal(row.headers.cookie, undefined);
  assert.equal(row.headers["x-github-event"], "push");
  store.close();
});

test("filters: source, event, sinceId cursor, search with LIKE escaping, order and truncation", () => {
  const store = openWebhookStore(":memory:");
  store.insert({ source: "github", headers: { "x-github-event": "push" }, body: '{"n":1}' });
  store.insert({ source: "stripe", headers: {}, body: '{"type":"invoice.paid","pct":"100%"}' });
  const third = store.insert({ source: "github", headers: { "x-github-event": "issues" }, body: '{"n":3}' });

  assert.equal(store.query({ source: "github" }).count, 2);
  assert.equal(store.query({ source: "github", event: "issues" }).count, 1);

  // Cursor: only rows newer than the previous lastId.
  const first = store.query({ order: "asc", limit: 1 });
  const next = store.query({ sinceId: first.lastId!, order: "asc" });
  assert.equal(next.count, 2);
  assert.equal(next.lastId, third.id);

  // `%` in the search text is matched literally, not as a wildcard.
  assert.equal(store.query({ search: "100%" }).count, 1);
  assert.equal(store.query({ search: "1%" }).count, 0);

  // Newest first by default; limit flags truncation.
  const page = store.query({ limit: 2 });
  assert.equal(page.truncated, true);
  assert.deepEqual(page.webhooks.map((w) => w.source), ["github", "stripe"]);
  store.close();
});

test("time filters compare against receivedAt", () => {
  const store = openWebhookStore(":memory:");
  store.insert({ source: "s", headers: {}, body: "{}" });
  assert.equal(store.query({ since: "2000-01-01T00:00:00Z" }).count, 1);
  assert.equal(store.query({ until: "2000-01-01T00:00:00Z" }).count, 0);
  store.close();
});

test("rows beyond WEBHOOK_MAX_ROWS are pruned oldest-first", () => {
  const store = openWebhookStore(":memory:", 3);
  for (let i = 1; i <= 5; i++) store.insert({ source: "s", headers: {}, body: `{"n":${i}}` });
  const res = store.query({ order: "asc", limit: 10 });
  assert.equal(res.count, 3);
  assert.deepEqual(res.webhooks.map((w) => (w.body as { n: number }).n), [3, 4, 5]);
  store.close();
});

test("sources summarises counts and event breakdown", () => {
  const store = openWebhookStore(":memory:");
  store.insert({ source: "github", headers: { "x-github-event": "push" }, body: "{}" });
  store.insert({ source: "github", headers: { "x-github-event": "push" }, body: "{}" });
  store.insert({ source: "github", headers: {}, body: "plain" });
  store.insert({ source: "stripe", headers: {}, body: '{"type":"invoice.paid"}' });
  const sources = store.sources();
  assert.equal(sources.length, 2);
  const github = sources.find((s) => s.source === "github")!;
  assert.equal(github.count, 3);
  assert.deepEqual(github.events, { push: 2, "(none)": 1 });
  store.close();
});
