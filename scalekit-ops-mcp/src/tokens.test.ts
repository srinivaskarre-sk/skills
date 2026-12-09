import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_LIVE_TOKENS, TokenStore, parseMintRequest } from "./tokens.js";

const policy = { ceiling: new Set(["read_gcp_logs", "query_metrics"]), defaultTtlSeconds: 600, maxTtlSeconds: 900 };

test("verify returns the principal for a live token and null otherwise", () => {
  let now = 1_000;
  const s = new TokenStore(() => now);
  const { token, principal } = s.add({ label: "a", tools: new Set(["read_gcp_logs"]), expiresAt: 2_000 });
  assert.equal(s.verify(token)?.id, principal.id);
  assert.deepEqual([...(s.verify(token)?.tools ?? [])], ["read_gcp_logs"]);
  assert.equal(s.verify("nope"), null);
  assert.equal(s.verify(""), null);
  now = 2_000;
  assert.equal(s.verify(token), null, "expired");
  assert.equal(s.size, 0, "pruned");
});

test("remove revokes immediately", () => {
  const s = new TokenStore(() => 0);
  const { token, principal } = s.add({ label: "a", tools: null, expiresAt: 10 });
  s.remove(principal.id);
  assert.equal(s.verify(token), null);
});

test("live token count is capped", () => {
  const s = new TokenStore(() => 0);
  for (let i = 0; i < MAX_LIVE_TOKENS; i++) s.add({ label: "a", tools: null, expiresAt: 10 });
  assert.throws(() => s.add({ label: "a", tools: null, expiresAt: 10 }), /too many/);
});

test("parseMintRequest enforces the ceiling and requires explicit tools", () => {
  assert.deepEqual([...parseMintRequest({ tools: ["read_gcp_logs"] }, policy).tools], ["read_gcp_logs"]);
  assert.throws(() => parseMintRequest({}, policy), /non-empty/);
  assert.throws(() => parseMintRequest({ tools: [] }, policy), /non-empty/);
  assert.throws(() => parseMintRequest({ tools: ["*"] }, policy), /not allowed/);
  assert.throws(() => parseMintRequest({ tools: ["query_table"] }, policy), /not allowed for agent tokens: query_table/);
  assert.throws(() => parseMintRequest({ tools: [1] }, policy), /strings/);
  assert.throws(() => parseMintRequest({ tools: ["__proto__"] }, policy), /not allowed/);
});

test("parseMintRequest ttl and label", () => {
  assert.equal(parseMintRequest({ tools: ["query_metrics"] }, policy).ttlSeconds, 600);
  assert.equal(parseMintRequest({ tools: ["query_metrics"], ttlSeconds: 30 }, policy).ttlSeconds, 30);
  assert.equal(parseMintRequest({ tools: ["query_metrics"], ttlSeconds: 99_999 }, policy).ttlSeconds, 900, "capped");
  assert.throws(() => parseMintRequest({ tools: ["query_metrics"], ttlSeconds: 0 }, policy), /positive/);
  assert.throws(() => parseMintRequest({ tools: ["query_metrics"] }, { ...policy, maxTtlSeconds: 0 }), /shut down/);
  assert.equal(parseMintRequest({ tools: ["query_metrics"], label: "triage-bot" }, policy).label, "triage-bot");
  assert.throws(() => parseMintRequest({ tools: ["query_metrics"], label: "bad label!" }, policy), /label/);
});
